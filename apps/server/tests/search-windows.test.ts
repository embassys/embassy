/**
 * A connection's search window (D249), through the whole server: the owner
 * sets it on `/v1/connections`, every read of that connection keeps to it
 * and the provider is asked only for that time, whoever asks; a read naming
 * its own dates outside it waits for the owner, their own assistant's too,
 * and runs as asked once they approve it. Gmail, Google Calendar, Drive and
 * Todoist are fakes that record what they were asked.
 */
import { SCOPES as GOOGLE_SCOPES } from '@embassys/connector-google';
import { SCOPES as TODOIST_SCOPES } from '@embassys/connector-todoist';
import { windowDays } from '@embassys/connector-sdk';
import { Keyring } from '@embassys/core';
import { people } from '@embassys/people';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { allowReads, assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const DOC_TYPE = 'application/vnd.google-apps.document';
const DAY_MS = 24 * 60 * 60 * 1000;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;
/** The owner's own assistant, and another person's. */
let mine: string;
let theirs: string;
/** The owner's connections by slug, as `/v1/connections` names them. */
const product: Record<string, { id: string; search_window: Record<string, unknown> | null }> = {};

/** What each provider was asked. */
const asked = {
  gmail: [] as string[],
  calendar: [] as URLSearchParams[],
  drive: [] as string[],
  todoist: [] as URLSearchParams[],
};

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.url === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.hostname === 'gmail.googleapis.com') {
    if (url.pathname.endsWith('/messages')) {
      asked.gmail.push(url.searchParams.get('q') ?? '');
      return Response.json({ messages: [{ id: 'm1' }] });
    }
    if (url.pathname.endsWith('/messages/m1'))
      return Response.json({
        id: 'm1',
        threadId: 't1',
        snippet: 'The report',
        internalDate: String(Date.now() - DAY_MS),
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: people.kai.email },
            { name: 'Subject', value: 'Report' },
          ],
          body: { data: btoa('The report.') },
        },
      });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/calendarList'))
    return Response.json(
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      { status: 403 },
    );
  if (url.hostname === 'www.googleapis.com' && url.pathname.includes('/calendar/v3/')) {
    asked.calendar.push(url.searchParams);
    return Response.json({ items: [] });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files')) {
    asked.drive.push(url.searchParams.get('q') ?? '');
    return Response.json({
      files: [
        {
          id: 'd1',
          name: 'Budget',
          mimeType: DOC_TYPE,
          modifiedTime: new Date(Date.now() - DAY_MS).toISOString(),
          webViewLink: 'https://docs.google.com/document/d/d1/edit',
          trashed: false,
        },
      ],
    });
  }
  if (url.hostname === 'api.todoist.com') {
    if (url.pathname.endsWith('/projects'))
      return Response.json({ results: [{ id: 'p1', name: 'Work' }], next_cursor: null });
    if (url.pathname.endsWith('/tasks') || url.pathname.endsWith('/tasks/filter')) {
      asked.todoist.push(url.searchParams);
      return Response.json({ results: [], next_cursor: null });
    }
  }
  return new Response('unexpected', { status: 599 });
}

async function connect(connector: string, scopes: string[]): Promise<string> {
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  const ownerKey = idOf('user', ownerId);
  await harness.storage.system.connections.save({
    ownerId: ownerKey,
    connector,
    subject: `${connector}-1`,
    label: people.ada.email,
    scopes,
    accessToken: await vault.seal('access-token', `access:${ownerId}:${connector}:${connector}-1`),
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  // The owner lets their agents read it at once (every tool asks by default, D289).
  await allowReads(owner);
  const saved = await harness.storage.system.connections.list(ownerKey);
  return saved.find((c) => c.connector === connector)!.id;
}

/** Sets a connection's window as the apps do; its answer, and the status. */
async function setWindow(slug: string, window: unknown) {
  const response = await owner.request(`/v1/connections/${product[slug]!.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ search_window: window }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Today's day, `days` from now. */
const day = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
/** Gmail's `after:` for the start of a day. */
const after = (d: string) => `after:${Date.parse(`${d}T00:00:00Z`) / 1000 - 1}`;

async function approve(id: string, connection: string) {
  const decided = await owner.json(`/v1/requests/${id}/approve`, {
    guardrails: { before_release: false },
    connection_ids: [connection],
    expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
  });
  expect(decided.status).toBe(201);
}

beforeAll(async () => {
  harness = await testStorage();
  const embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: (input) => outbound(input as Request) },
    timing: { requestWaitMs: 0 },
  });
  app = embassy.app;
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  for (const [connector, settings] of Object.entries({
    google: { clientId: 'test.apps.googleusercontent.com', clientSecret: 'google-secret' },
    todoist: { clientId: 'todoist-client', clientSecret: 'todoist-secret' },
  }))
    expect((await owner.json(`/v1/admin/connectors/${connector}`, settings)).status).toBe(200);
  await connect('google', GOOGLE_SCOPES);
  await connect('todoist', TODOIST_SCOPES);
  const listed = (await (await owner.request('/v1/connections')).json()) as {
    id: string;
    connector_slug: string;
    search_window: Record<string, unknown> | null;
  }[];
  for (const c of listed) product[c.connector_slug] = c;
  mine = await assistantToken(() => app, owner, CLIENT, CALLBACK);

  const member = new Browser(() => app);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: people.max.email, role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: people.max.name,
    password: 'member-password-1',
  });
  expect((await member.signIn(people.max.email, 'member-password-1')).status).toBe(200);
  theirs = await assistantToken(() => app, member, CLIENT, CALLBACK);
});
afterAll(() => harness.close());

describe('setting a window', () => {
  test('each connection says what its window limits, and keeps to none at first', () => {
    expect(Object.keys(product).sort()).toEqual([
      'google_calendar',
      'google_docs',
      'google_gmail',
      'todoist',
    ]);
    expect(product.google_gmail!.search_window).toEqual({
      from: null,
      to: null,
      from_date: null,
      to_date: null,
      field: 'received',
    });
    expect(product.google_calendar!.search_window).toMatchObject({ field: 'start' });
    expect(product.google_docs!.search_window).toMatchObject({ field: 'modified' });
    expect(product.todoist!.search_window).toMatchObject({ field: 'created' });
  });

  test('a period from today or days, refusing anything else', async () => {
    const set = await setWindow('google_gmail', { from: '-P6M', to: null });
    expect(set.status).toBe(200);
    expect(set.body.search_window).toEqual({
      from: '-P6M',
      to: null,
      ...Object.fromEntries(
        Object.entries(windowDays({ from: '-P6M', to: null }, new Date())).map(([k, v]) => [
          `${k}_date`,
          v,
        ]),
      ),
      field: 'received',
    });
    for (const bad of [{ from: 'six months' }, { from: '-P6M', to: null, extra: 1 }, 'P1M'])
      expect(await setWindow('google_docs', bad)).toMatchObject({
        status: 422,
        body: { reason: 'search_window_invalid' },
      });
    expect(await setWindow('google_docs', { from: 'P1M', to: '-P1M' })).toMatchObject({
      status: 422,
      body: { reason: 'search_window_invalid' },
    });
    // Listed as set; both ends open takes it off.
    const listed = (await (await owner.request('/v1/connections')).json()) as {
      id: string;
      search_window: Record<string, unknown>;
    }[];
    expect(listed.find((c) => c.id === product.google_gmail!.id)!.search_window).toMatchObject({
      from: '-P6M',
    });
    expect((await setWindow('todoist', { from: '-P1M', to: null })).status).toBe(200);
    expect((await setWindow('todoist', { from: null, to: null })).body.search_window).toMatchObject(
      { from: null, to: null },
    );
  });
});

describe('your own assistant', () => {
  test('reads email inside the window, and Gmail is asked for that time', async () => {
    const from = windowDays({ from: '-P6M', to: null }, new Date()).from!;
    const result = await toolCall(() => app, mine, 'read_email', { query_search: 'report' });
    expect(result).toMatchObject({
      status: 'succeeded',
      search_windows: [{ account: people.ada.email, from, to: null }],
    });
    expect(asked.gmail.at(-1)).toContain(after(from));
  });

  test('dates of its own outside the window wait for you, and run as asked once you approve', async () => {
    const old = { query_search: 'report AND date:[2025-01-01 TO 2025-02-01]' };
    const waiting = await toolCall(() => app, mine, 'read_email', old);
    expect(waiting).toMatchObject({ status: 'waiting', outside_search_window: true });
    expect(String(waiting.approve_url)).toContain('/app/requests/');
    const id = waiting.request_id as string;
    // The request says which accounts it reaches outside, and their windows.
    const request = (await (await owner.request(`/v1/requests/${id}`)).json()) as Record<
      string,
      unknown
    >;
    expect(request.outside_search_window).toEqual([
      expect.objectContaining({
        connection_id: product.google_gmail!.id,
        label: people.ada.email,
        from: '-P6M',
        field: 'received',
      }),
    ]);
    await approve(id, product.google_gmail!.id);
    const before = asked.gmail.length;
    expect(await toolCall(() => app, mine, 'read_email', old)).toMatchObject({
      status: 'succeeded',
    });
    expect(asked.gmail.length).toBe(before + 1);
    expect(asked.gmail.at(-1)).toContain(after('2025-01-01'));
    expect(asked.gmail.at(-1)).not.toContain(
      after(windowDays({ from: '-P6M', to: null }, new Date()).from!),
    );
  });

  test('a calendar read left open keeps to the window; one from before it waits', async () => {
    expect((await setWindow('google_calendar', { from: '-P7D', to: 'P3D' })).status).toBe(200);
    const read = await toolCall(() => app, mine, 'read_calendar', { show_titles: true });
    expect(read).toMatchObject({ status: 'succeeded' });
    expect(asked.calendar.at(-1)!.get('timeMax')).toBe(`${day(4)}T00:00:00.000Z`);
    expect(
      await toolCall(() => app, mine, 'read_calendar', {
        show_titles: true,
        from: `${day(-30)}T00:00:00Z`,
      }),
    ).toMatchObject({ status: 'waiting', outside_search_window: true });
  });

  test('tasks are asked for by when they were added', async () => {
    expect((await setWindow('todoist', { from: '-P30D', to: null })).status).toBe(200);
    expect(await toolCall(() => app, mine, 'read_tasks', {})).toMatchObject({
      status: 'succeeded',
    });
    expect(asked.todoist.at(-1)!.get('query')).toBe(`created after: ${day(-31)}`);
  });
});

describe('someone else’s assistant', () => {
  let docs: string;

  test('reads documents only inside the window, under the permission given', async () => {
    expect((await setWindow('google_docs', { from: '-P1M', to: null })).status).toBe(200);
    const from = windowDays({ from: '-P1M', to: null }, new Date()).from!;
    const waiting = await toolCall(() => app, theirs, 'read_doc', {
      target: 'admin',
      query_search: 'budget',
    });
    expect(waiting).toMatchObject({ status: 'waiting' });
    expect(waiting.outside_search_window).toBeUndefined();
    docs = waiting.request_id as string;
    await approve(docs, product.google_docs!.id);
    expect(
      await toolCall(() => app, theirs, 'read_doc', { target: 'admin', query_search: 'budgets' }),
    ).toMatchObject({ status: 'succeeded', request_id: docs });
    expect(asked.drive.at(-1)).toContain(`modifiedTime >= '${from}T00:00:00'`);
  });

  test('a narrower search naming days outside it asks the owner again', async () => {
    const old = { target: 'admin', query_search: 'budget', modified_to: '2025-12-31' };
    const waiting = await toolCall(() => app, theirs, 'read_doc', old);
    expect(waiting).toMatchObject({ status: 'waiting', outside_search_window: true });
    const id = waiting.request_id as string;
    expect(id).not.toBe(docs);
    // Both people see the days it names; the owner also why it waits.
    const shown = (await (await owner.request(`/v1/requests/${id}`)).json()) as Record<
      string,
      unknown
    >;
    expect(shown.asked_dates).toEqual({ from: null, to: '2025-12-31', field: 'modified' });
    expect(shown.outside_search_window).toMatchObject([{ field: 'modified', from: '-P1M' }]);
    await approve(id, product.google_docs!.id);
    expect(await toolCall(() => app, theirs, 'read_doc', old)).toMatchObject({
      status: 'succeeded',
      request_id: id,
    });
    expect(asked.drive.at(-1)).toContain("modifiedTime < '2026-01-01T00:00:00'");
    expect(asked.drive.at(-1)).not.toContain('modifiedTime >=');
  });
});

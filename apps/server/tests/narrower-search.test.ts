/**
 * An approved search covers a narrower one (D248), through the whole server:
 * another person's assistant asks over /mcp, the owner approves in the app,
 * and a narrower `read_email`, `read_doc` or `read_tasks` runs under that
 * permission without asking again, sending the narrower search to the
 * provider. A wider or different one still asks.
 */
import { SCOPES as GOOGLE_SCOPES } from '@embassys/connector-google';
import { SCOPES as TODOIST_SCOPES } from '@embassys/connector-todoist';
import { Keyring } from '@embassys/core';
import { people } from '@embassys/people';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const DOC_TYPE = 'application/vnd.google-apps.document';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;
let token: string;
const accounts: Record<string, string> = {};

/** The searches each provider was sent. */
const sent = { gmail: [] as string[], drive: [] as string[], todoist: [] as string[] };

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
      sent.gmail.push(url.searchParams.get('q') ?? '');
      return Response.json({ messages: [{ id: 'm1' }] });
    }
    if (url.pathname.endsWith('/messages/m1'))
      return Response.json({
        id: 'm1',
        threadId: 't1',
        snippet: 'The March report',
        internalDate: String(Date.parse('2026-11-10T09:00:00Z')),
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: people.kai.email },
            { name: 'Subject', value: 'March report' },
          ],
          body: { data: btoa('Attached is the March report.') },
        },
      });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files')) {
    const file = {
      id: 'd1',
      name: 'Budget 2027',
      mimeType: DOC_TYPE,
      modifiedTime: '2026-11-12T10:00:00Z',
      webViewLink: 'https://docs.google.com/document/d/d1/edit',
      trashed: false,
    };
    if (url.pathname.endsWith('/files/d1')) return Response.json(file);
    sent.drive.push(url.searchParams.get('q') ?? '');
    return Response.json({ files: [file] });
  }
  if (url.hostname === 'docs.googleapis.com')
    return Response.json({
      documentId: 'd1',
      title: 'Budget 2027',
      body: {
        content: [{ paragraph: { elements: [{ textRun: { content: 'Travel: 4,000\n' } }] } }],
      },
    });
  if (url.hostname === 'api.todoist.com') {
    if (url.pathname.endsWith('/projects'))
      return Response.json({
        results: [
          { id: 'p1', name: 'Work' },
          { id: 'p2', name: 'Home' },
        ],
        next_cursor: null,
      });
    if (url.pathname.endsWith('/tasks')) {
      const project = url.searchParams.get('project_id');
      sent.todoist.push(project ?? 'every project');
      return Response.json({
        results: [
          {
            id: 't1',
            content: 'Send the March report',
            description: '',
            project_id: project ?? 'p1',
            priority: 1,
            labels: [],
            checked: false,
            is_deleted: false,
            due: null,
          },
        ],
        next_cursor: null,
      });
    }
  }
  return new Response('unexpected', { status: 599 });
}

/** Stores a connected account for the owner, as finishing the provider's consent does. */
async function connect(connector: string, label: string, scopes: string[]): Promise<string> {
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  const owner = idOf('user', ownerId);
  await harness.storage.system.connections.save({
    ownerId: owner,
    connector,
    subject: `${connector}-1`,
    label,
    scopes,
    accessToken: await vault.seal('access-token', `access:${ownerId}:${connector}:${connector}-1`),
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const saved = await harness.storage.system.connections.list(owner);
  return saved!.find((c) => c.connector === connector)!.id;
}

/** The member's assistant asks for the owner's data. */
function ask(tool: string, args: Record<string, unknown>) {
  return toolCall(() => app, token, tool, { target: 'admin', ...args });
}

async function pending(): Promise<string[]> {
  const listed = (await (await owner.request('/v1/requests?status=pending')).json()) as {
    id: string;
  }[];
  return listed.map((r) => r.id);
}

/** Asks, sees it wait, and has the owner approve it for that account until 2030. */
async function approved(tool: string, args: Record<string, unknown>, account: string) {
  const asked = await ask(tool, args);
  expect(asked).toMatchObject({ status: 'waiting' });
  const id = asked.request_id as string;
  const decided = await owner.json(`/v1/requests/${id}/approve`, {
    guardrails: { before_release: false },
    connection_ids: [account],
    expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
  });
  expect(decided.status).toBe(201);
  return id;
}

/** Asks and expects it to wait for the owner, who then declines it. */
async function asksAgain(tool: string, args: Record<string, unknown>) {
  const asked = await ask(tool, args);
  expect(asked, JSON.stringify(args)).toMatchObject({ status: 'waiting' });
  expect((await owner.json(`/v1/requests/${String(asked.request_id)}/deny`, {})).status).toBe(200);
}

/** Runs at once, under the permission `id`, and the access log says so. */
async function runsUnder(id: string, tool: string, args: Record<string, unknown>) {
  const before = await pending();
  const result = await ask(tool, args);
  expect(result, JSON.stringify(args)).toMatchObject({ status: 'succeeded', request_id: id });
  expect(await pending()).toEqual(before);
  const [latest] = await harness.storage.system.accessLog.list(idOf('user', ownerId));
  expect(latest).toMatchObject({ outcome: 'ok', permissionId: id });
  return result;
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
  accounts.google = await connect('google', people.ada.email, GOOGLE_SCOPES);
  accounts.todoist = await connect('todoist', people.ada.email, TODOIST_SCOPES);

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
  token = await assistantToken(() => app, member, CLIENT, CALLBACK);
});
afterAll(() => harness.close());

describe('read_email', () => {
  let id: string;

  test('the owner approves a search for rep', async () => {
    id = await approved('read_email', { query_search: 'rep' }, accounts.google!);
    expect(await ask('read_email', { query_search: 'rep' })).toMatchObject({
      status: 'succeeded',
      request_id: id,
    });
  });

  test('a narrower search runs under it, and Gmail is sent the narrower search', async () => {
    for (const query_search of ['report', 'REPORTS', 'rep AND march', 'reply OR report'])
      await runsUnder(id, 'read_email', { query_search });
    const result = await runsUnder(id, 'read_email', {
      query_search: 'report AND date:[2026-11-01 TO 2026-12-01]',
    });
    expect(result).toMatchObject({ data: { records: [{ subject: 'March report' }] } });
    expect(sent.gmail.at(-1)).toContain('report');
    expect(sent.gmail.at(-1)).not.toMatch(/\brep\b/);
  });

  test('a wider or different search still asks', async () => {
    for (const query_search of [
      'prep',
      're',
      'rep OR march',
      'march',
      'subject:report',
      'report march',
      'march AND -rep',
    ])
      await asksAgain('read_email', { query_search });
  });
});

describe('read_doc', () => {
  let id: string;

  test('a search whose words start with the approved words runs under it', async () => {
    id = await approved('read_doc', { query_search: 'budget' }, accounts.google!);
    for (const query_search of ['budgets', 'Budget 2027', 'the budget'])
      await runsUnder(id, 'read_doc', { query_search });
    expect(sent.drive.at(-1)).toContain("fullText contains 'the budget'");
  });

  test('a document the narrower search finds opens under it', async () => {
    const opened = await runsUnder(id, 'read_doc', { query_search: 'budgets', document: 'd1' });
    expect(JSON.stringify(opened)).toContain('Travel: 4,000');
  });

  test('a shorter or different word still asks', async () => {
    for (const query_search of ['bud', 'rebudget', 'travel'])
      await asksAgain('read_doc', { query_search });
  });
});

describe('read_tasks', () => {
  test('one project approved does not cover every project', async () => {
    const work = await approved('read_tasks', { project: 'Work' }, accounts.todoist!);
    await runsUnder(work, 'read_tasks', { project: 'Work', due_by: '2026-12-01' });
    await asksAgain('read_tasks', { project: 'Home' });
    await asksAgain('read_tasks', {});
  });

  test('every project approved covers any one of them', async () => {
    const every = await approved('read_tasks', {}, accounts.todoist!);
    await runsUnder(every, 'read_tasks', { project: 'Home' });
    expect(sent.todoist.at(-1)).toBe('p2');
  });
});

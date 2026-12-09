/**
 * Own-agent destination selection for `write_calendar` and `send_email`:
 * - When the tool runs immediately (Allowed / Auto-approved) and has several
 *   writable calendars (inside one account or across accounts), MCP 2026-07-28+
 *   clients elicit a single combined choice with the primary calendar preselected
 *   on a single account; older/non-elicitation clients receive `account_required`
 *   with `calendar_id` / `calendar` / `primary` to ask in chat.
 * - When the tool asks each time (held as `pending_review`), the write is held
 *   immediately without eliciting so the person picks once on the review page.
 * - Someone else's permission keeps its approved `bindings` and never elicits
 *   sub-calendars or lets the caller override the target calendar.
 */
import { google } from '@embassys/connector-google';
import { ConnectorRegistry } from '@embassys/connector-sdk';
import { Access, Connections, Permissions, Vault, type People } from '@embassys/core';
import { people as everyone } from '@embassys/people';
import { idOf, type Id } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { EmbassyMcp, type McpCaller } from '../src/index.ts';

const PUBLIC_URL = 'https://tenant.example';
const NOW = new Date('2026-10-17T12:00:00Z');

const { kai, noor } = everyone;
const SOLO_ID = idOf('user', 'cal-solo');
const MULTI_ID = idOf('user', 'cal-multi');
const OTHER_ID = idOf('user', 'cal-other');

const PEOPLE = [
  { id: SOLO_ID, email: kai.email, username: kai.handle, name: kai.name },
  { id: MULTI_ID, email: noor.email, username: noor.handle, name: noor.name },
  { id: OTHER_ID, email: 'other@example.com', username: 'other', name: 'Other Person' },
];
const people: People = {
  find: async (target) =>
    PEOPLE.find((p) => p.email === target.toLowerCase() || p.username === target.toLowerCase()) ??
    null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};

let close: () => Promise<void>;
let storage: Awaited<ReturnType<typeof testStorage>>['storage'];
let connections: Connections;
let permissions: Permissions;
let handle: (request: Request, caller: McpCaller) => Promise<Response>;

const createdEvents: { token: string; calendarId: string; summary: string }[] = [];
const sentEmails: { token: string }[] = [];

async function fakeGoogleFetch(
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

  if (url.pathname === '/calendar/v3/users/me/calendarList') {
    const minRole = url.searchParams.get('minAccessRole');
    if (token === 'tok-solo') {
      const items = [
        { id: kai.email, summary: 'Work', primary: true, accessRole: 'owner' },
        { id: 'family@group.calendar.example', summary: 'Family', accessRole: 'owner' },
        { id: 'holidays@group.calendar.example', summary: 'Holidays', accessRole: 'reader' },
      ].filter((c) => (minRole === 'owner' ? c.accessRole === 'owner' : true));
      return Response.json({ items });
    }
    if (token === 'tok-multi-work') {
      return Response.json({
        items: [
          { id: noor.email, summary: 'Work', primary: true },
          { id: 'team@group.calendar.google.com', summary: 'Team' },
        ],
      });
    }
    if (token === 'tok-multi-home') {
      return Response.json({
        items: [{ id: 'home@example.com', summary: 'Personal', primary: true }],
      });
    }
    return Response.json({ items: [] });
  }

  const insertMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
  if (insertMatch && req.method === 'POST') {
    const calendarId = decodeURIComponent(insertMatch[1]!);
    const body = (await req.json()) as {
      id?: string;
      summary?: string;
      start: { dateTime: string; timeZone?: string };
      end: { dateTime: string; timeZone?: string };
    };
    createdEvents.push({ token, calendarId, summary: body.summary ?? 'Busy' });
    return Response.json({
      id: body.id ?? `evt-${createdEvents.length}`,
      status: 'confirmed',
      summary: body.summary ?? 'Busy',
      start: body.start,
      end: body.end,
    });
  }

  if (url.pathname === '/gmail/v1/users/me/messages/send' && req.method === 'POST') {
    sentEmails.push({ token });
    return Response.json({ id: `msg-${sentEmails.length}` });
  }

  return new Response(`unexpected ${req.method} ${url.pathname}`, { status: 404 });
}

let vault: Vault;

async function connectGoogle(
  ownerId: Id<'user'>,
  subject: string,
  label: string,
  token: string,
): Promise<Id<'connection'>> {
  const saved = await storage.system.connections.save({
    ownerId,
    connector: 'google',
    subject,
    label,
    accessToken: await vault.seal(token, `access:${ownerId}:google:${subject}`),
    refreshToken: null,
    expiresAt: new Date(NOW.getTime() + 3_600_000),
    scopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/calendar.events.readonly',
      'https://www.googleapis.com/auth/calendar.events.owned',
      'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ],
  });
  return saved.id;
}

const testVaultKey = Vault.generateKey();

let soloConnId: Id<'connection'>;
let multiWorkId: Id<'connection'>;
let multiHomeId: Id<'connection'>;

beforeAll(async () => {
  const started = await testStorage();
  storage = started.storage;
  close = () => started.close();
  vault = await Vault.fromKey(testVaultKey);
  await started.addUser(SOLO_ID, kai.email);
  await started.addUser(MULTI_ID, noor.email);
  await started.addUser(OTHER_ID, 'other@example.com');
  const registry = new ConnectorRegistry();
  registry.add(google, { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'csec' });
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: PUBLIC_URL,
    fetch: fakeGoogleFetch,
    now: () => NOW,
  });
  const access = new Access({
    registry,
    connections,
    log: storage.system.accessLog,
    audit: storage.system.audit,
    executions: storage.system.executions,
    fetch: fakeGoogleFetch,
    vault,
    now: () => NOW,
  });
  permissions = new Permissions({
    store: storage.system.permissions,
    actions: storage.system.actions,
    executions: storage.system.executions,
    vault,
    access,
    connections,
    people,
    waitMs: 0,
    now: () => NOW,
  });
  handle = new EmbassyMcp({ registry, permissions, publicUrl: PUBLIC_URL }).handler();

  soloConnId = await connectGoogle(SOLO_ID, 'sub-solo', kai.email, 'tok-solo');
  multiWorkId = await connectGoogle(MULTI_ID, 'sub-work', noor.email, 'tok-multi-work');
  multiHomeId = await connectGoogle(MULTI_ID, 'sub-home', 'home@example.com', 'tok-multi-home');
});

afterAll(async () => {
  await close?.();
});

async function connectClient(
  caller: McpCaller,
  elicitation: { form?: Record<string, never>; url?: Record<string, never> } | null,
  answer?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const questions: Record<string, unknown>[] = [];
  const client = new Client(
    { name: 'test', version: '1' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      ...(elicitation ? { capabilities: { elicitation } } : {}),
    },
  );
  if (elicitation && answer) {
    client.setRequestHandler('elicitation/create', async (request) => {
      const params = request.params as Record<string, unknown>;
      questions.push(params);
      return (await answer(params)) as { action: 'accept' };
    });
  }
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
      fetch: (input, init) => handle(new Request(input, init), caller),
    }),
  );
  return { client, questions };
}

const slot = (hour: number, title: string) => ({
  from: `2026-10-20T${String(hour).padStart(2, '0')}:00:00Z`,
  to: `2026-10-20T${String(hour + 1).padStart(2, '0')}:00:00Z`,
  title,
  timezone: 'UTC',
});

describe('calendar and account write destination elicitation & review choices', () => {
  test('single account with multiple calendars: Ask each time holds for review with primary default, and confirm writes to chosen calendar', async () => {
    const caller: McpCaller = { userId: SOLO_ID, clientId: 'client-ask' };
    const { client, questions } = await connectClient(caller, { form: {} }, async () => ({
      action: 'accept',
      content: {},
    }));
    const res = await client.callTool({ name: 'write_calendar', arguments: slot(9, 'Dentist') });
    // Held directly without eliciting, so the person is asked once on the review page.
    expect(questions).toHaveLength(0);
    expect(res.structuredContent).toMatchObject({ status: 'pending_review' });
    const reviewId = (res.structuredContent as { review_id: string }).review_id;

    const choices = await permissions.reviewChoices(SOLO_ID, idOf('action', reviewId));
    expect(choices).toMatchObject({
      field: 'calendar',
      noun: 'calendar',
      defaultIndex: 0,
      options: [
        {
          account_id: soloConnId,
          account: kai.email,
          destination_id: 'primary',
          destination: 'Work',
          primary: true,
        },
        {
          account_id: soloConnId,
          account: kai.email,
          destination_id: 'family@group.calendar.example',
          destination: 'Family',
        },
      ],
    });

    const confirmed = await permissions.confirm(SOLO_ID, idOf('action', reviewId), {
      account: soloConnId,
      destination: 'family@group.calendar.example',
    });
    expect(confirmed.status).toBe('succeeded');
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-solo',
      calendarId: 'family@group.calendar.example',
      summary: 'Dentist',
    });

    // Older client confirming without destination on a single account defaults cleanly to primary.
    const res2 = await client.callTool({ name: 'write_calendar', arguments: slot(10, 'Standup') });
    const reviewId2 = (res2.structuredContent as { review_id: string }).review_id;
    const confirmed2 = await permissions.confirm(SOLO_ID, idOf('action', reviewId2));
    expect(confirmed2.status).toBe('succeeded');
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-solo',
      calendarId: 'primary',
      summary: 'Standup',
    });
    await client.close();
  });

  test('single account with multiple calendars: Allowed elicits with primary preselected as default, and falls back in chat when client cannot elicit', async () => {
    const caller: McpCaller = { userId: SOLO_ID, clientId: 'client-allowed' };
    await storage.system.permissions.setToolSetting(
      {
        userId: SOLO_ID,
        clientId: 'client-allowed',
        connectionId: soloConnId,
        tool: 'calendar.write',
      },
      'allowed',
      NOW,
    );

    const { client, questions } = await connectClient(caller, { form: {} }, async (params) => {
      const schema = params.requestedSchema as {
        properties: {
          account: { default?: string; oneOf: { const: string; title: string }[] };
        };
      };
      // Primary calendar is preselected as the JSON Schema default.
      expect(schema.properties.account.default).toBe(JSON.stringify([soloConnId, 'primary']));
      const family = schema.properties.account.oneOf.find((o) => o.title === 'Family')!;
      return { action: 'accept', content: { account: family.const } };
    });

    const res = await client.callTool({ name: 'write_calendar', arguments: slot(11, 'Dinner') });
    expect(questions).toHaveLength(1);
    expect(res.structuredContent).toMatchObject({ status: 'succeeded' });
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-solo',
      calendarId: 'family@group.calendar.example',
      summary: 'Dinner',
    });

    // Passing `calendar` explicitly skips elicitation.
    const direct = await client.callTool({
      name: 'write_calendar',
      arguments: { ...slot(12, 'Lunch'), calendar: 'Family' },
    });
    expect(questions).toHaveLength(1);
    expect(direct.structuredContent).toMatchObject({ status: 'succeeded' });
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-solo',
      calendarId: 'family@group.calendar.example',
      summary: 'Lunch',
    });
    await client.close();

    // Non-elicitation client gets `account_required` with calendar_id / calendar / primary.
    const silent = await connectClient(caller, null);
    const fallback = await silent.client.callTool({
      name: 'write_calendar',
      arguments: slot(13, 'Walk'),
    });
    expect(fallback.structuredContent).toMatchObject({
      status: 'account_required',
      code: 'account_required',
      accounts: [
        {
          account_id: soloConnId,
          account: kai.email,
          calendar_id: 'primary',
          calendar: 'Work',
          primary: true,
        },
        {
          account_id: soloConnId,
          account: kai.email,
          calendar_id: 'family@group.calendar.example',
          calendar: 'Family',
        },
      ],
    });
    await silent.client.close();
  });

  test('multiple accounts: Allowed elicits all writable calendars in one form with no default; Ask each time holds both calendar and email for review', async () => {
    const askCaller: McpCaller = { userId: MULTI_ID, clientId: 'multi-ask' };
    const { client: askClient, questions: askQuestions } = await connectClient(
      askCaller,
      { form: {} },
      async () => ({ action: 'accept', content: {} }),
    );

    // Ask each time: send_email holds for review without eliciting, and confirms on chosen account.
    const emailHeld = await askClient.callTool({
      name: 'send_email',
      arguments: { to: kai.email, subject: 'Hi', body: 'Hello' },
    });
    expect(askQuestions).toHaveLength(0);
    expect(emailHeld.structuredContent).toMatchObject({ status: 'pending_review' });
    const emailReviewId = (emailHeld.structuredContent as { review_id: string }).review_id;
    const emailChoices = await permissions.reviewChoices(MULTI_ID, idOf('action', emailReviewId));
    expect(emailChoices).toMatchObject({
      field: null,
      noun: 'account',
      defaultIndex: null,
      options: [
        { account_id: multiWorkId, account: noor.email },
        { account_id: multiHomeId, account: 'home@example.com' },
      ],
    });
    await expect(
      permissions.confirm(MULTI_ID, idOf('action', emailReviewId)),
    ).rejects.toMatchObject({
      reason: 'account_choice_required',
    });
    const emailSent = await permissions.confirm(MULTI_ID, idOf('action', emailReviewId), {
      account: multiHomeId,
    });
    expect(emailSent.status).toBe('succeeded');
    expect(sentEmails.at(-1)).toEqual({ token: 'tok-multi-home' });
    await askClient.close();

    // Allowed across multiple accounts: elicits all 3 writable calendars in one picker with no default.
    const allowedCaller: McpCaller = { userId: MULTI_ID, clientId: 'multi-allowed' };
    for (const id of [multiWorkId, multiHomeId]) {
      await storage.system.permissions.setToolSetting(
        { userId: MULTI_ID, clientId: 'multi-allowed', connectionId: id, tool: 'calendar.write' },
        'allowed',
        NOW,
      );
    }
    const { client: allowedClient, questions: multiQuestions } = await connectClient(
      allowedCaller,
      { form: {} },
      async (params) => {
        const schema = params.requestedSchema as {
          properties: {
            account: { default?: string; oneOf: { const: string; title: string }[] };
          };
        };
        expect(schema.properties.account.default).toBeUndefined();
        expect(schema.properties.account.oneOf.map((o) => o.title)).toEqual([
          `${noor.email} — Work (Default)`,
          `${noor.email} — Team`,
          'home@example.com — Personal (Default)',
        ]);
        const team = schema.properties.account.oneOf.find((o) => o.title.endsWith('Team'))!;
        return { action: 'accept', content: { account: team.const } };
      },
    );
    const multiRes = await allowedClient.callTool({
      name: 'write_calendar',
      arguments: slot(15, 'Sync'),
    });
    expect(multiQuestions).toHaveLength(1);
    expect(multiRes.structuredContent).toMatchObject({ status: 'succeeded' });
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-multi-work',
      calendarId: 'team@group.calendar.google.com',
      summary: 'Sync',
    });
    await allowedClient.close();
  });

  test("someone else's permission keeps its approved calendar binding and never elicits sub-calendars", async () => {
    const otherCaller: McpCaller = { userId: OTHER_ID, clientId: 'other-client' };
    const { client, questions } = await connectClient(otherCaller, { form: {} }, async () => ({
      action: 'accept',
      content: {},
    }));
    // Ask permission for Kai's calendar; Kai approves with binding `primary`.
    const asked = await client.callTool({
      name: 'write_calendar',
      arguments: { ...slot(16, 'Meet'), target: kai.email, calendar: 'Family' },
    });
    expect(questions).toHaveLength(0);
    const requestId = (asked.structuredContent as { request_id: string }).request_id;
    await permissions.approve(SOLO_ID, idOf('permission', requestId), {
      connectionIds: [soloConnId],
      bindings: { calendars: ['primary'], send_updates: 'none' },
    });
    expect(createdEvents.at(-1)).toEqual({
      token: 'tok-solo',
      calendarId: 'primary',
      summary: 'Meet',
    });
    await client.close();
  });
});

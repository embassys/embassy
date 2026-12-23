import { people as everyone } from '@embassys/people';
import { idOf } from '@embassys/storage';
import { mkdir, writeFile } from 'node:fs/promises';
import { CARD_COMPACT_HTML, CARD_COMPACT_URI, CARD_HTML, CARD_URI } from '@embassys/card';
import { openCardHost, type CardHost } from '@embassys/card-host';
import { google } from '@embassys/connector-google';
import { ConnectorRegistry, defineCapability, defineConnector } from '@embassys/connector-sdk';
import { Access, Connections, Permissions, Vault, type People } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { MCP_APP_MIME, EmbassyMcp, SKILL_URI, type McpCaller } from '../src/index.ts';

const PUBLIC_URL = 'https://tenant.example';
const NOW = new Date('2026-10-17T12:00:00Z');
let close: () => Promise<void>;
let storage: Awaited<ReturnType<typeof testStorage>>['storage'];
let handle: (request: Request, caller: McpCaller) => Promise<Response>;
let permissions: Permissions;
const actionVault = await Vault.fromKey(Vault.generateKey());

/** The people these tests sign in as. */
const PEOPLE = [
  { id: idOf('user', 'owner'), email: 'owner@example.com', username: 'owner', name: 'Olive Owner' },
  {
    id: idOf('user', 'stranger'),
    email: 'stranger@example.com',
    username: 'stranger',
    name: 'Sam Stranger',
  },
  { id: idOf('user', 'pair'), email: 'pair@example.com', username: 'pair', name: 'Pat Pair' },
  {
    id: idOf('user', 'newcomer'),
    email: 'newcomer@example.com',
    username: 'newcomer',
    name: 'Noa Newcomer',
  },
  {
    id: idOf('user', 'lapsed'),
    email: 'lapsed@example.com',
    username: 'lapsed',
    name: 'Lee Lapsed',
  },
];
const people: People = {
  find: async (target) =>
    PEOPLE.find((p) => p.email === target.toLowerCase() || p.username === target.toLowerCase()) ??
    null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};
const self = (caller: McpCaller) => PEOPLE.find((p) => p.id === caller.userId)!.email;

function embassyMcp(registry: ConnectorRegistry, access: Access, connections: Connections) {
  const permissions = new Permissions({
    store: storage.system.permissions,
    actions: storage.system.actions,
    executions: storage.system.executions,
    vault: actionVault,
    access,
    connections,
    people,
    waitMs: 0,
    now: () => NOW,
  });
  return {
    permissions,
    handler: new EmbassyMcp({ registry, permissions, publicUrl: PUBLIC_URL }).handler(),
  };
}
const owner: McpCaller = {
  userId: idOf('user', 'owner'),
  clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
};
/** An owner with two Google accounts. */
const twoAccounts: McpCaller = { userId: idOf('user', 'pair'), clientId: 'c' };
/** Someone with no account connected yet. */
const newcomer: McpCaller = { userId: idOf('user', 'newcomer'), clientId: 'c' };

const { kai } = everyone;
/** A newsletter as Gmail sends it: long tracking links, a button around a table, a picture-only link. */
const TRACKING =
  'https://click.example.com/ls/click?upn=u001.Qm9ndXMtdHJhY2tpbmctdG9rZW4tZm9yLXRlc3Rz&amp;utm_source=news&amp;utm_medium=email';
const NEWSLETTER =
  `<table><tr><td><a href="${TRACKING}"><img src="https://example.com/logo.png" alt="Example News"></a></td></tr></table>` +
  `<p>Read <a href="${TRACKING}"><b>our new report</b></a> before Friday.</p>` +
  `<table><tr><td><a href="${TRACKING}"><table><tr><td>Shop now</td></tr></table></a></td></tr></table>` +
  '<p>Or see https://example.com/news/2026/11/plan?ref=mail</p>';

/** Whether the work account lists its calendars: its main one and Team (D242). */
let listsTeam = false;

/** Google, as far as these tests need it. */
async function googleFetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const token = new Headers(init?.headers).get('authorization');
  if (
    url.pathname === '/calendar/v3/users/me/calendarList' &&
    listsTeam &&
    token === 'Bearer ya29.work'
  )
    return Response.json({
      items: [
        { id: 'pair@work.example', summary: 'pair@work.example', primary: true },
        { id: 'team@group.calendar.google.com', summary: 'Team', backgroundColor: '#f83a22' },
      ],
    });
  if (
    url.pathname === '/calendar/v3/calendars/primary/events' &&
    url.searchParams.get('timeMin') === '2026-11-01T00:00:00.000Z'
  ) {
    // Two pages per account, for the cursor tests.
    const who = token === 'Bearer ya29.work' ? 'w' : 'e';
    const page = url.searchParams.get('pageToken') ? 2 : 1;
    const hour = who === 'w' ? '09' : '12';
    return Response.json({
      items: [
        {
          id: `${who}${page}`,
          summary: 'Paged',
          start: { dateTime: `2026-10-1${7 + page}T${hour}:00:00Z` },
          end: { dateTime: `2026-10-1${7 + page}T${hour}:30:00Z` },
          status: 'confirmed',
        },
      ],
      ...(page === 1 ? { nextPageToken: `${who}-page-2` } : {}),
    });
  }
  if (url.pathname === '/calendar/v3/calendars/primary/events' && token === 'Bearer ya29.work') {
    return Response.json({
      items: [
        {
          id: 'w1',
          summary: 'Standup',
          start: { dateTime: '2026-10-18T09:00:00Z' },
          end: { dateTime: '2026-10-18T09:15:00Z' },
          status: 'confirmed',
        },
      ],
    });
  }
  if (url.pathname === '/calendar/v3/calendars/primary/events') {
    return Response.json({
      items: [
        {
          id: 'e1',
          summary: 'Lunch',
          start: { dateTime: '2026-10-18T12:00:00Z' },
          end: { dateTime: '2026-10-18T13:00:00Z' },
          status: 'confirmed',
        },
      ],
    });
  }
  if (url.pathname === '/calendar/v3/calendars/team%40group.calendar.google.com/events') {
    return Response.json({
      items: [
        {
          id: 't1',
          summary: 'Team sync',
          start: { dateTime: '2026-10-18T10:00:00Z' },
          end: { dateTime: '2026-10-18T10:30:00Z' },
          status: 'confirmed',
        },
      ],
    });
  }
  if (url.pathname === '/gmail/v1/users/me/messages') {
    return Response.json({ messages: [{ id: 'news1' }] });
  }
  if (url.pathname === '/gmail/v1/users/me/messages/news1') {
    const body = btoa(NEWSLETTER).replace(/\+/g, '-').replace(/\//g, '_');
    return Response.json({
      id: 'news1',
      snippet: 'This week',
      internalDate: String(Date.parse('2026-10-17T09:00:00Z')),
      payload: {
        mimeType: 'text/html',
        headers: [
          { name: 'From', value: `${kai.name} <${kai.email}>` },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Subject', value: 'This week' },
        ],
        body: { data: body },
      },
    });
  }
  if (url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
    return Response.json({ id: 'doc1' });
  }
  return new Response('not found', { status: 404 });
}

/** Allows a tool for all of a person's agents on each of their accounts, rather than Ask each time (D263). */
async function allowAll(userId: string, tool: string): Promise<void> {
  for (const account of await storage.system.connections.list(idOf('user', userId)))
    await storage.system.permissions.setToolSetting(
      { userId: idOf('user', userId), clientId: null, connectionId: account.id, tool },
      'allowed',
      NOW,
    );
}

beforeAll(async () => {
  const harness = await testStorage();
  storage = harness.storage;
  close = () => harness.close();
  const registry = new ConnectorRegistry().add(google, {
    clientId: 'x.apps.googleusercontent.com',
    clientSecret: 's',
  });
  const vault = await Vault.fromKey(Vault.generateKey());
  const connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: PUBLIC_URL,
    fetch: googleFetch,
    now: () => NOW,
  });
  const access = new Access({
    log: storage.system.accessLog,
    registry,
    connections,
    fetch: googleFetch,
    now: () => NOW,
  });
  await harness.addUser('owner', 'owner@example.com');
  await harness.addUser('stranger', 'stranger@example.com');
  const key = { ownerId: idOf('user', 'owner'), connector: 'google', subject: 'g-1' };
  await storage.system.connections.save({
    ...key,
    label: 'owner@gmail.com',
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    accessToken: await vault.seal('ya29.token', `access:owner:google:g-1`),
    refreshToken: null,
    expiresAt: new Date('2026-10-17T13:00:00Z'),
  });
  await harness.addUser('newcomer', 'newcomer@example.com');
  await harness.addUser('lapsed', 'lapsed@example.com');
  await storage.system.connections.save({
    ownerId: idOf('user', 'lapsed'),
    connector: 'google',
    subject: 'g-lapsed',
    label: 'lapsed@gmail.com',
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    accessToken: await vault.seal('ya29.token', `access:lapsed:google:g-lapsed`),
    refreshToken: null,
    expiresAt: new Date('2026-10-17T13:00:00Z'),
  });
  await harness.addUser('pair', 'pair@example.com');
  for (const [subject, label, token] of [
    ['g-home', 'pair@gmail.com', 'ya29.token'],
    ['g-work', 'pair@work.example', 'ya29.work'],
  ] as const) {
    await storage.system.connections.save({
      ownerId: idOf('user', 'pair'),
      connector: 'google',
      subject,
      label,
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: await vault.seal(token, `access:pair:google:${subject}`),
      refreshToken: null,
      expiresAt: new Date('2026-10-17T13:00:00Z'),
    });
  }
  ({ handler: handle, permissions } = embassyMcp(registry, access, connections));
  // Accounts their people connected before every tool asked (D289): their
  // reads stay Allowed, as a server keeps them once.
  await permissions.keepReads(['owner', 'lapsed', 'pair'].map((id) => idOf('user', id)));
});
afterAll(() => close());

async function connect(caller: McpCaller) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    fetch: (input, init) => handle(new Request(input, init), caller),
  });
  await client.connect(transport);
  return client;
}

describe('modern clients', () => {
  test('list read_calendar with its card and call it', async () => {
    const client = await connect(owner);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'read_calendar')!;
    // It may ask another person, so it is not read-only, but it changes nothing (D285).
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(tool.inputSchema.properties).toHaveProperty('from');
    const uri = (tool._meta!.ui as { resourceUri: string }).resourceUri;
    expect(uri).toMatch(/^ui:\/\/embassys\/request-[0-9a-f]{16}\.html$/);
    expect(tool._meta?.['openai/outputTemplate']).toBe(uri);

    const result = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: 'owner@example.com' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'e1', title: 'Lunch' }], next_cursor: null, untrusted_content: true },
      view: { kind: 'calendar.events', window: { start: expect.any(String) } },
      stage: 'complete',
      terminal: true,
      owner: { handle: 'owner', display_name: 'Olive Owner' },
    });
    expect(tool.annotations).toMatchObject({ idempotentHint: true });
    // Reads cover every account; only writes name one.
    expect(tool.inputSchema.properties).not.toHaveProperty('account');
    expect(tools.find((t) => t.name === 'write_calendar')!.inputSchema.properties).toHaveProperty(
      'account',
    );
    expect(tools.find((t) => t.name === 'write_calendar')!.annotations).toMatchObject({
      destructiveHint: true,
      idempotentHint: true,
    });
    // Every tool's name for people is also in its annotations, where directories read it.
    for (const t of tools) expect(t.annotations?.title).toBe(t.title);
    expect(tool.annotations?.title).toBe('Read calendar');

    const view = await client.readResource({ uri });
    expect(view.contents[0]).toMatchObject({ uri, mimeType: MCP_APP_MIME });
    expect((view.contents[0] as { text: string }).text).toBe(CARD_HTML);
    await client.close();
  });

  test("the card names the server's brand to hosts, at the same address", async () => {
    const branded = new EmbassyMcp({
      registry: new ConnectorRegistry(),
      permissions,
      publicUrl: PUBLIC_URL,
      brand: { name: 'Acme' },
    }).handler();
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => branded(new Request(input, init), owner),
      }),
    );
    // Not listed but to OpenAI's assistants (D290): this one reads it at the tools' address.
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(CARD_URI);
    const { resourceTemplates } = await client.listResourceTemplates();
    const card = resourceTemplates.find(
      (t) => t.uriTemplate === 'ui://embassys/request-{hash}.html',
    )!;
    expect(card).toMatchObject({ title: 'Acme request' });
    expect(card._meta?.['openai/widgetDescription']).toMatch(
      /^Shows the progress of an Acme request/,
    );
    const view = (await client.readResource({ uri: CARD_URI })).contents[0] as { text: string };
    expect(view.text).toContain('<title>Acme request</title>');
    await client.close();
  });

  test("an earlier card's address, from a host's cached tool list, gets this card", async () => {
    const client = await connect(owner);
    const earlier = 'ui://embassys/request-0123456789abcdef.html';
    const view = (await client.readResource({ uri: earlier })).contents[0] as {
      uri: string;
      mimeType: string;
      text: string;
      _meta: Record<string, unknown>;
    };
    expect(view).toMatchObject({ uri: earlier, mimeType: MCP_APP_MIME, text: CARD_HTML });
    expect(view._meta['openai/widgetDomain']).toBe(PUBLIC_URL);
    // Only a card's address: anything else under it is still not found.
    await expect(
      client.readResource({ uri: 'ui://embassys/request-not-a-hash.html' }),
    ).rejects.toThrow();
    // No card is listed for this assistant, which is not OpenAI's (D290).
    const { resources } = await client.listResources();
    expect(resources.filter((r) => r.uri.startsWith('ui://'))).toEqual([]);
    await client.close();
  });

  test('a write keeps its receipt in the result envelope, with what it wrote for the card', async () => {
    await allowAll('owner', 'docs.write');
    const client = await connect(owner);
    const result = await client.callTool({
      name: 'write_doc',
      arguments: { target: 'owner@example.com', action: 'create', title: 'Notes', content: '# Hi' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 'succeeded',
      data: { status: 'created', document_id: 'doc1' },
      view: { kind: 'documents.create' },
    });
    expect(result._meta?.['ai.embassys/records']).toEqual([
      { id: 'doc1', title: 'Notes', content: '# Hi' },
    ]);
    await client.close();
  });

  test('your own data with no account connected yet waits for you', async () => {
    const client = await connect({ userId: idOf('user', 'newcomer'), clientId: 'c' });
    const result = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: 'newcomer' },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'waiting',
      approve_url: expect.stringMatching(new RegExp(`^${PUBLIC_URL}/app/requests/`)),
    });
    expect((result.content as { text: string }[])[0]!.text).toContain(
      `${PUBLIC_URL}/app/connections`,
    );
    await client.close();
  });

  test('several accounts: one read covers all and names the account of each event', async () => {
    const client = await connect(twoAccounts);
    const all = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: 'pair@example.com' },
    });
    expect(all.structuredContent).toMatchObject({
      data: {
        records: [
          {
            id: 'w1',
            title: 'Standup',
            account: 'pair@work.example',
            account_id: expect.any(String),
          },
          { id: 'e1', title: 'Lunch', account: 'pair@gmail.com', account_id: expect.any(String) },
        ],
        next_cursor: null,
      },
    });
    expect(JSON.stringify(all.content)).toContain(
      'From pair@gmail.com (google), pair@work.example (google).',
    );
    await client.close();
  });

  test('a page cursor is sealed and bound to its caller and query', async () => {
    const client = await connect(twoAccounts);
    const args = {
      show_titles: true,
      target: 'pair@example.com',
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-08T00:00:00Z',
    };
    const first = await client.callTool({ name: 'read_calendar', arguments: args });
    expect(first.structuredContent).toMatchObject({
      data: { records: [{ id: 'w1' }, { id: 'e1' }] },
    });
    const cursor = (first.structuredContent as { data: { next_cursor: string } }).data.next_cursor;
    expect(cursor).toMatch(/^v1\./);
    expect(cursor).not.toContain('page-2');

    const second = await client.callTool({ name: 'read_calendar', arguments: { ...args, cursor } });
    expect(second.structuredContent).toMatchObject({
      data: {
        records: [
          { id: 'w2', account: 'pair@work.example' },
          { id: 'e2', account: 'pair@gmail.com' },
        ],
        next_cursor: null,
      },
    });

    const refusal = async (caller: McpCaller, extra: Record<string, unknown>) => {
      const other = caller === twoAccounts ? client : await connect(caller);
      const result = await other.callTool({
        name: 'read_calendar',
        arguments: { ...args, ...extra },
      });
      if (other !== client) await other.close();
      expect(result.isError).toBe(true);
      return {
        error: (result.structuredContent as { error: string }).error,
        text: (result.content as { text: string }[])[0]!.text,
      };
    };
    expect(await refusal(twoAccounts, { cursor: 'e-page-2' })).toEqual({
      error: 'cursor_invalid',
      text: 'cursor_invalid: cursor is malformed',
    });
    expect(await refusal(twoAccounts, { cursor, to: '2026-11-09T00:00:00Z' })).toEqual({
      error: 'cursor_mismatch:query',
      text: 'cursor_mismatch:query: cursor was issued for different query parameters; start the read again with these parameters',
    });
    expect(
      await refusal({ userId: idOf('user', 'pair'), clientId: 'another' }, { cursor }),
    ).toEqual({
      error: 'cursor_mismatch:credential',
      text: 'cursor_mismatch:credential: cursor was issued to a different agent',
    });
    await client.close();
  });

  test('invalid arguments are refused before anything runs', async () => {
    const client = await connect(owner);
    const result = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: 'owner@example.com', from: 'tomorrow' },
    });
    expect(result.isError).toBe(true);
    await client.close();
  });
});

describe("another person's calendar", () => {
  const stranger: McpCaller = {
    userId: idOf('user', 'stranger'),
    clientId: 'https://chatgpt.com/client',
  };
  const ask = {
    target: 'owner',
    show_titles: true,
    from: '2026-10-18T00:00:00Z',
    to: '2026-10-19T00:00:00Z',
  };

  test('asks the owner, runs once approved, and stops when revoked', async () => {
    const client = await connect(stranger);
    const first = await client.callTool({ name: 'read_calendar', arguments: ask });
    expect(first.isError).toBeFalsy();
    const waiting = first.structuredContent as Record<string, unknown>;
    expect(waiting).toMatchObject({
      status: 'waiting',
      owner: { handle: 'owner', display_name: 'Olive Owner' },
      check_after_seconds: 300,
      stage: 'permission',
      terminal: false,
    });
    expect(waiting).not.toHaveProperty('data');
    const requestId = waiting.request_id as string;

    // Asking again joins the same request.
    const again = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'OWNER@example.com' },
    });
    expect(again.structuredContent).toMatchObject({ status: 'waiting', request_id: requestId });

    await permissions.approve(idOf('user', 'owner'), idOf('permission', requestId), {
      expiry: { mode: 'forever' },
      bindings: { calendars: ['primary'] },
    });
    const approved = await client.callTool({ name: 'read_calendar', arguments: ask });
    expect(approved.structuredContent).toMatchObject({
      status: 'succeeded',
      data: { records: [{ title: 'Lunch' }] },
      request_id: requestId,
      access_until: null,
    });
    // A narrower range is inside the approval; a wider one asks again.
    const inside = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, from: '2026-10-18T06:00:00Z' },
    });
    expect(inside.structuredContent).toMatchObject({ status: 'succeeded' });
    const wider = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, to: '2026-10-20T00:00:00Z' },
    });
    expect(wider.structuredContent).toMatchObject({ status: 'waiting' });
    expect((wider.structuredContent as { request_id: string }).request_id).not.toBe(requestId);

    // The listing: live grants this user holds, not requests, and whether this assistant can use each.
    const listed = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: 'list_grants', arguments: args })).structuredContent as {
        role: string;
        grants: Record<string, unknown>[];
        saved_links: unknown[];
        next_cursor: string | null;
      };
    expect(await listed({})).toEqual({
      role: 'requester',
      grants: [
        expect.objectContaining({
          grant_id: requestId,
          status: 'active',
          owner: { handle: 'owner', display_name: 'Olive Owner' },
          usable_by_this_agent: true,
          this_assistant: 'allowed',
        }),
      ],
      saved_links: [],
      next_cursor: null,
    });
    expect((await listed({ role: 'owner' })).grants).toEqual([]);
    expect((await listed({ status: 'revoked' })).grants).toEqual([]);

    const ended = await client.callTool({
      name: 'revoke_grant',
      arguments: { grant_id: requestId },
    });
    expect(ended.structuredContent).toEqual({ grant_id: requestId, status: 'revoked' });
    const after = await client.callTool({ name: 'read_calendar', arguments: ask });
    expect(after.structuredContent).toMatchObject({ status: 'waiting' });
    const followed = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, request_id: requestId },
    });
    expect(followed.structuredContent).toMatchObject({
      status: 'permission_inactive',
      terminal: true,
    });
    await client.close();
  });

  test('a declined request is reported, and an unknown person is refused', async () => {
    const client = await connect(stranger);
    const asked = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'pair', purpose: 'Plan dinner' },
    });
    const requestId = (asked.structuredContent as { request_id: string }).request_id;
    expect(
      (await permissions.get(idOf('user', 'pair'), idOf('permission', requestId)))?.permission
        .purpose,
    ).toBe('Plan dinner');
    await permissions.deny(idOf('user', 'pair'), idOf('permission', requestId));
    const followed = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'pair', request_id: requestId },
    });
    expect(followed.structuredContent).toMatchObject({ status: 'declined', terminal: true });

    const nobody = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'nobody@example.com' },
    });
    expect(nobody.isError).toBe(true);
    expect(nobody.structuredContent).toEqual({ error: 'target_not_found' });
    await client.close();
  });

  test('each account reads every one of its calendars, chosen by nobody (D242)', async () => {
    listsTeam = true;
    const client = await connect(stranger);
    const asked = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'pair', purpose: 'Plan the week' },
    });
    const requestId = (asked.structuredContent as { request_id: string }).request_id;
    // No choice of calendar to make, and one an older app still sends is not kept.
    await permissions.approve(idOf('user', 'pair'), idOf('permission', requestId), {
      expiry: { mode: 'forever' },
      bindings: { calendars: ['primary'] },
    });
    const read = await client.callTool({
      name: 'read_calendar',
      arguments: { ...ask, target: 'pair', purpose: 'Plan the week' },
    });
    const events = (
      read.structuredContent as { data: { records: { title: string; account: string }[] } }
    ).data.records;
    // The work account lists Team beside its main calendar; the other cannot list
    // its calendars (no scope for it) and reads its main one.
    expect(events.map((e) => [e.account, e.title])).toEqual([
      ['pair@work.example', 'Standup'],
      ['pair@work.example', 'Team sync'],
      ['pair@gmail.com', 'Lunch'],
    ]);
    await client.close();
    listsTeam = false;
  });
});

describe('a connector without settings', () => {
  test('its tools are listed and refuse with not_connected, even for stored accounts', async () => {
    const registry = new ConnectorRegistry().offer(google);
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
    });
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      fetch: googleFetch,
    });
    const unconfigured = embassyMcp(registry, access, connections).handler;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => unconfigured(new Request(input, init), owner),
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'read_calendar',
      'write_calendar',
      'update_calendar',
      'read_email',
      'send_email',
      'read_doc',
      'write_doc',
      'get_record_details',
      'get_attachment_download',
      'download_attachment',
      'upload_attachment',
      'list_grants',
      'revoke_grant',
    ]);
    const result = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: 'owner@example.com' },
    });
    // Answered as a status the card can act on, not an error.
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 'connection_unavailable',
      code: 'connection_required',
      terminal: true,
    });
    // write_doc's own checks survive into the tool's schema, so nobody approves an incomplete write.
    const incomplete = await client.callTool({
      name: 'write_doc',
      arguments: { action: 'create', target: 'owner@example.com' },
    });
    expect(incomplete.isError).toBe(true);
    expect(JSON.stringify(incomplete.content)).toContain('title_required');
    await client.close();
  });
});

describe("what one company's assistants are offered (D251)", () => {
  const chatgpt: McpCaller = {
    userId: idOf('user', 'owner'),
    clientId: 'https://chatgpt.com/oauth/client-metadata.json',
    maker: 'OpenAI',
  };
  const claude: McpCaller = { ...owner, maker: 'Anthropic' };

  async function connectTo(
    handler: (request: Request, caller: McpCaller) => Promise<Response>,
    caller: McpCaller,
  ) {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => handler(new Request(input, init), caller),
      }),
    );
    return client;
  }

  test('a tool the deployment hides from a company is not listed, run or in the skill for its assistants', async () => {
    const hiding = new EmbassyMcp({
      registry: new ConnectorRegistry().offer(google),
      permissions,
      publicUrl: PUBLIC_URL,
      hiddenFrom: { OpenAI: ['send_email'] },
    }).handler();

    const openai = await connectTo(hiding, chatgpt);
    const names = (await openai.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('send_email');
    expect(names).toContain('read_email');
    await expect(
      openai.callTool({
        name: 'send_email',
        arguments: { to: 'stranger@example.com', subject: 'Hi', body: 'Hello' },
      }),
    ).rejects.toThrow('Tool send_email not found');
    const skill = (await openai.readResource({ uri: SKILL_URI })).contents[0] as { text: string };
    expect(skill.text).not.toContain('send_email');
    expect(skill.text).toContain('read_email');
    await openai.close();

    // Another company's assistant, and one nothing names, get every tool.
    for (const caller of [claude, owner]) {
      const other = await connectTo(hiding, caller);
      expect((await other.listTools()).tools.map((t) => t.name)).toContain('send_email');
      const text = (await other.readResource({ uri: SKILL_URI })).contents[0] as { text: string };
      expect(text.text).toContain('send_email');
      await other.close();
    }
  });

  test("the card names its domain to OpenAI's assistants only", async () => {
    const card = async (caller: McpCaller) => {
      const client = await connectTo(handle, caller);
      const view = (await client.readResource({ uri: CARD_URI })).contents[0]!;
      await client.close();
      return (view._meta as { ui: Record<string, unknown> }).ui;
    };
    expect((await card(chatgpt)).domain).toBe(PUBLIC_URL);
    // Claude draws no card whose domain is not its own sandbox's.
    expect(await card(claude)).not.toHaveProperty('domain');
    expect(await card(owner)).not.toHaveProperty('domain');
  });

  test("OpenAI's assistants get the compact card, every other the readable one (D286)", async () => {
    const seen = async (caller: McpCaller) => {
      const client = await connectTo(handle, caller);
      const tool = (await client.listTools()).tools.find((t) => t.name === 'read_calendar')!;
      const uri = (tool._meta!.ui as { resourceUri: string }).resourceUri;
      const listed = (await client.listResources()).resources.map((r) => r.uri);
      const view = (await client.readResource({ uri })).contents[0] as { text: string };
      const version = (await client.readResource({ uri: 'embassys://app/version' }))
        .contents[0] as { text: string };
      await client.close();
      return { uri, template: tool._meta!['openai/outputTemplate'], listed, view, version };
    };
    const openai = await seen(chatgpt);
    expect(openai.uri).toBe(CARD_COMPACT_URI);
    expect(openai.template).toBe(CARD_COMPACT_URI);
    expect(openai.listed).toContain(CARD_COMPACT_URI);
    expect(openai.view.text).toBe(CARD_COMPACT_HTML);
    expect(JSON.parse(openai.version.text)).toMatchObject({ resource_uri: CARD_COMPACT_URI });
    for (const caller of [claude, owner]) {
      const other = await seen(caller);
      expect(other.uri).toBe(CARD_URI);
      expect(other.template).toBe(CARD_URI);
      // Read at the address the tools name, and not listed (D290).
      expect(other.listed.filter((uri) => uri.startsWith('ui://'))).toEqual([]);
      expect(other.view.text).toBe(CARD_HTML);
      expect(JSON.parse(other.version.text)).toMatchObject({ resource_uri: CARD_URI });
    }
    // Both builds are one card: the same build id, so each knows when a newer one is deployed.
    const id = (html: string) => /embassys-app-build" content="([0-9a-f]{16})"/.exec(html)?.[1];
    expect(id(CARD_COMPACT_HTML)).toBe(id(CARD_HTML));
    expect(CARD_COMPACT_HTML.length).toBeLessThan(CARD_HTML.length / 1.5);
  });
});

describe('2025-era clients', () => {
  async function rpc(
    body: unknown,
  ): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
    const response = await handle(
      new Request(`${PUBLIC_URL}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify(body),
      }),
      owner,
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const data = response.headers.get('content-type')?.includes('text/event-stream')
      ? text
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .at(-1)!
      : text;
    return JSON.parse(data) as { result?: Record<string, unknown> };
  }

  test('initialize, list and call statelessly, as Claude and ChatGPT do', async () => {
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'claude-ai', version: '0.1.0' },
      },
    });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'embassy' },
    });
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect((list.result!.tools as { name: string }[]).map((t) => t.name)).toEqual([
      'read_calendar',
      'write_calendar',
      'update_calendar',
      'read_email',
      'send_email',
      'read_doc',
      'write_doc',
      'get_record_details',
      'get_attachment_download',
      'download_attachment',
      'upload_attachment',
      'list_grants',
      'revoke_grant',
    ]);
    const call = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'read_calendar',
        arguments: {
          show_titles: true,
          target: 'owner@example.com',
          from: '2026-10-18T00:00:00Z',
          to: '2026-10-19T00:00:00Z',
        },
      },
    });
    expect(call.result).toMatchObject({
      structuredContent: { data: { records: [{ title: 'Lunch' }] } },
    });
  });
});

describe('the card in an MCP Apps host', () => {
  let host: CardHost;
  // Starting and closing Chromium can take longer than the default hook timeout while the whole suite runs.
  beforeAll(async () => {
    host = await openCardHost();
  }, 30_000);
  // A browser that is slow to close under load must not fail the suite: give it 20 seconds, then move on.
  afterAll(
    () =>
      Promise.race([
        host?.close().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 20_000).unref()),
      ]),
    30_000,
  );

  async function toolAndView(caller: McpCaller, args: Record<string, unknown>) {
    const client = await connect(caller);
    const { tools } = await client.listTools();
    const uri = (tools[0]!._meta!.ui as { resourceUri: string }).resourceUri;
    const view = (await client.readResource({ uri })).contents[0] as {
      text: string;
      _meta?: { ui?: { csp?: Record<string, string[]> } };
    };
    const result = await client.callTool({
      name: 'read_calendar',
      arguments: { show_titles: true, target: self(caller), ...args },
    });
    await client.close();
    return { html: view.text, csp: view._meta?.ui?.csp, toolInput: args, toolResult: result };
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`draws the events in ${theme} mode within its CSP`, async () => {
      const card = await host.render({
        ...(await toolAndView(owner, { from: '2026-10-18T00:00:00Z' })),
        theme,
      });
      await mkdir('test-results/cards', { recursive: true });
      await writeFile(`test-results/cards/calendar-${theme}.png`, card.screenshot);
      expect(card.errors).toEqual([]);
      expect(card.text).toContain('Lunch');
      expect(card.sizedAfterResult).toBe(true);
      // Sized to its content: the day's grid, not the frame it started in (150px by default).
      expect(Math.max(...card.heights)).toBeGreaterThan(300);
      expect(Math.max(...card.heights)).toBeLessThan(1200);
    });
  }

  test('draws the events of every account', async () => {
    const card = await host.render(
      await toolAndView(twoAccounts, { from: '2026-10-18T00:00:00Z' }),
    );
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('Standup');
    expect(card.text).toContain('Lunch');
  });

  test('says when the account is disconnected', async () => {
    const lapsed = { userId: idOf('user', 'lapsed'), clientId: 'c' };
    await toolAndView(lapsed, {});
    const [account] = await storage.system.connections.list(idOf('user', 'lapsed'));
    await storage.system.connections.updateProduct(
      { ownerId: idOf('user', 'lapsed'), connectionId: account!.id, kind: 'calendar' },
      { status: 'disconnected' },
      NOW,
    );
    const card = await host.render(await toolAndView(lapsed, {}));
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('Account disconnected');
  });

  async function cardHtml(): Promise<string> {
    const client = await connect(owner);
    const { tools } = await client.listTools();
    const uri = (tools[0]!._meta!.ui as { resourceUri: string }).resourceUri;
    const view = (await client.readResource({ uri })).contents[0] as { text: string };
    await client.close();
    return view.text;
  }
  const olive = { email: 'olive@example.com', username: 'olive', name: 'Olive Owner' };

  test('draws emails, documents and what a write wrote', async () => {
    const html = await cardHtml();
    await mkdir('test-results/cards', { recursive: true });
    const message = {
      id: 'm1',
      threadId: 't1',
      from: 'pat@example.com',
      fromName: 'Pat Pending',
      to: ['olive@example.com'],
      cc: [],
      subject: 'Quarterly plan',
      date: '2026-10-18T09:00:00Z',
      snippet: 'Here is the plan',
      body: 'Here is the plan for the quarter.',
      bodyTruncated: false,
      attachments: [],
      link: null,
    };
    const shown = async (toolResult: Record<string, unknown>, waitForText: string) => {
      const card = await host.render({
        html,
        toolInput: {},
        toolResult: { content: [], ...toolResult },
        waitForText,
      });
      expect(card.errors).toEqual([]);
      return card;
    };
    const emails = await shown(
      {
        structuredContent: {
          messages: [message],
          nextCursor: null,
          status: 'succeeded',
          owner: olive,
        },
      },
      'Quarterly plan',
    );
    await writeFile('test-results/cards/email-light.png', emails.screenshot);
    expect(emails.text).toContain('Pat Pending');
    const docs = await shown(
      {
        structuredContent: {
          documents: [
            {
              id: 'd1',
              title: 'Roadmap',
              url: 'https://docs.google.com/document/d/d1/edit',
              modified_at: '2026-10-18T09:00:00Z',
              body_text: '# Roadmap',
            },
          ],
          nextCursor: null,
          status: 'succeeded',
          owner: olive,
        },
      },
      'Roadmap',
    );
    await writeFile('test-results/cards/documents-light.png', docs.screenshot);
    // A write, in the envelope the server returns for it, with what it wrote beside it.
    const created = await shown(
      {
        structuredContent: {
          status: 'succeeded',
          owner: olive,
          data: {
            status: 'created',
            document_id: 'd2',
            url: 'https://docs.google.com/document/d/d2/edit',
          },
          view: { kind: 'documents.create' },
        },
        _meta: { 'ai.embassys/records': [{ id: 'd2', title: 'Minutes', content: 'Agreed.' }] },
      },
      'Document created',
    );
    await writeFile('test-results/cards/document-created-light.png', created.screenshot);
    expect(created.text).toContain('Agreed.');
    const sent = await shown(
      {
        structuredContent: {
          status: 'succeeded',
          owner: olive,
          data: { status: 'sent', message_id: 'm9' },
          view: { kind: 'email.send' },
        },
        _meta: {
          'ai.embassys/records': [
            { id: 'm9', to: ['pat@example.com'], subject: 'Hello Pat', body_text: 'Hi' },
          ],
        },
      },
      'Email sent',
    );
    await writeFile('test-results/cards/email-sent-light.png', sent.screenshot);
    expect(sent.text).toContain('Hello Pat');
  }, 30_000);

  test("an email's links reach the card as its words, opened through the host", async () => {
    const client = await connect(owner);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'read_email')!;
    const uri = (tool._meta!.ui as { resourceUri: string }).resourceUri;
    const view = (await client.readResource({ uri })).contents[0] as { text: string };
    const result = await client.callTool({
      name: 'read_email',
      arguments: { query_search: 'report', target: self(owner) },
    });
    await client.close();
    const link = TRACKING.replace(/&amp;/g, '&');
    // What the assistant reads: Markdown links, which it can repeat as links.
    expect(JSON.stringify(result.structuredContent)).toContain(
      JSON.stringify(`Read [our new report](${link}) before Friday.`).slice(1, -1),
    );
    const card = await host.render({
      html: view.text,
      toolInput: {},
      toolResult: result as Parameters<CardHost['render']>[0]['toolResult'],
      waitForText: 'our new report',
      click: ['.email-body a[title*="click.example.com"]'],
    });
    await mkdir('test-results/cards', { recursive: true });
    await writeFile('test-results/cards/email-newsletter-light.png', card.screenshot);
    expect(card.errors).toEqual([]);
    const anchors = [...card.html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map((m) => m[1]);
    expect(anchors).toEqual(['Example News', 'our new report', 'Shop now', 'example.com/news/…']);
    // The long addresses are never shown, only given as each link's title.
    expect(card.text).not.toContain('click.example.com');
    expect(card.text).not.toContain('](');
    expect(card.html).toContain(`title="${link.replace(/&/g, '&amp;')}"`);
    expect(card.openedLinks).toEqual([link]);
    expect(card.navigated).toBe(false);
  }, 30_000);

  test('draws a kind it has no view of its own for from the presentation it is sent', async () => {
    const card = await host.render({
      html: await cardHtml(),
      toolInput: {},
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner: olive,
          data: { records: [{ id: 'a', title: 'Groceries', body: 'eggs, milk' }] },
          view: { kind: 'notes.find' },
        },
        // As a server sends it for a plugin's capability (apps/server/src/plugin-catalog.ts).
        _meta: {
          'ai.embassys/presentation': {
            capability: {
              id: 'notes.find',
              kind: 'note',
              title: 'Read notes',
              effect: 'read',
              renderer: 'generic',
              present: {
                asks: 'read your notes',
                shared: { one: 'shared 1 note', other: 'shared {count} notes' },
              },
            },
            kind: {
              id: 'note',
              display_name: 'Notes',
              symbol: 'generic',
              renderer: 'generic',
              noun: { one: 'note', other: 'notes' },
              order: 100,
              fields: { id: 'ID', title: 'Title', body: 'Body' },
            },
            connectors: {
              acme_notes: {
                slug: 'acme_notes',
                kind: 'note',
                provider: 'notes',
                display_name: 'Acme Notes',
              },
            },
          },
        },
      },
      waitForText: 'Groceries',
    });
    await mkdir('test-results/cards', { recursive: true });
    await writeFile('test-results/cards/generic-light.png', card.screenshot);
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('Notes');
    expect(card.text).toContain('Body');
    expect(card.text).toContain('eggs, milk');
    expect(card.text).toContain('shared 1 note');
  }, 30_000);

  test('follows a waiting request and shows the events once approved', async () => {
    const asker: McpCaller = { userId: idOf('user', 'pair'), clientId: 'card' };
    const client = await connect(asker);
    const { tools } = await client.listTools();
    const uri = (tools[0]!._meta!.ui as { resourceUri: string }).resourceUri;
    const view = (await client.readResource({ uri })).contents[0] as { text: string };
    const args = {
      show_titles: true,
      target: 'owner',
      from: '2026-10-18T00:00:00Z',
      to: '2026-10-19T00:00:00Z',
    };
    const asked = await client.callTool({ name: 'read_calendar', arguments: args });
    const waiting = asked.structuredContent as Record<string, unknown>;
    expect(waiting).toMatchObject({
      status: 'waiting',
      continuation: {
        tool: 'read_calendar',
        arguments: { ...args, request_id: waiting.request_id },
      },
    });
    // The card checks the request at once, as it does when a host replays an old result.
    const asking = await host.render({
      html: view.text,
      toolInput: args,
      toolResult: asked,
      callTool: async (params) => (await client.callTool(params)) as typeof asked,
      waitForText: 'Waiting for Olive Owner',
      now: NOW,
    });
    await writeFile('test-results/cards/waiting-light.png', asking.screenshot);
    expect(asking.errors).toEqual([]);
    expect(asking.text).toContain('Waiting for Olive Owner');
    await permissions.approve(
      idOf('user', 'owner'),
      idOf('permission', waiting.request_id as string),
      {
        expiry: { mode: 'forever' },
        bindings: { calendars: ['primary'] },
      },
    );
    const calls: unknown[] = [];
    const card = await host.render({
      html: view.text,
      toolInput: args,
      toolResult: asked,
      callTool: async (params) => {
        calls.push(params);
        return (await client.callTool(params)) as typeof asked;
      },
      waitForText: 'Lunch',
      now: NOW,
    });
    await client.close();
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('Olive Owner');
    expect(calls).toMatchObject([
      { name: 'read_calendar', arguments: { ...args, request_id: waiting.request_id } },
    ]);
  }, 20_000);
});

describe('kept reads', () => {
  const notes = [
    { id: 'n1', title: 'One', body: 'First body' },
    { id: 'n2', title: 'Two' },
  ];
  const record = z.object({ id: z.string(), title: z.string(), body: z.string().optional() });
  const read = defineCapability<
    Record<string, never>,
    z.ZodObject<{ query: z.ZodString }>,
    z.ZodObject<{ notes: z.ZodArray<typeof record> }>
  >({
    id: 'notes.search',
    toolName: 'read_notes',
    kind: 'document',
    effect: 'read',
    title: 'Read notes',
    description: 'Searches notes.',
    input: z.object({ query: z.string() }),
    output: z.object({ notes: z.array(record) }),
    list: { records: 'notes' },
    approval: { rule: { match: 'exact' }, asks: 'wants to read your notes', purpose: 'Read notes' },
    run: async () => ({ notes }),
    keep: {
      recall: async (_context, _input, kept) => ({
        notes: notes.filter((n) => kept.ids.includes(n.id)),
      }),
      full: (r) => typeof r.body === 'string',
      details: {
        fields: ['body'],
        open: async (_context, _input, id) => ({
          ...notes.find((n) => n.id === id)!,
          body: `Body of ${id}`,
        }),
      },
    },
  });
  const connector = defineConnector({
    id: 'notes',
    displayName: 'Notes',
    kinds: ['document'],
    settings: z.object({}),
    auth: {
      type: 'oauth2',
      authorizeUrl: () => 'https://notes.example/auth',
      exchange: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
      refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
      identify: async () => ({ subject: 'n-1', label: 'owner@notes.example' }),
    },
    capabilities: [read],
  });

  test('a read names its execution, and get_record_details opens a record in full', async () => {
    const registry = new ConnectorRegistry().add(connector, {});
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
      now: () => NOW,
    });
    await storage.system.connections.save({
      ownerId: idOf('user', 'owner'),
      connector: 'notes',
      subject: 'n-1',
      label: 'owner@notes.example',
      scopes: [],
      accessToken: await vault.seal('a', 'access:owner:notes:n-1'),
      refreshToken: null,
      expiresAt: null,
    });
    await allowAll('owner', 'notes.search');
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      executions: storage.system.executions,
      fetch: googleFetch,
      now: () => NOW,
    });
    const kept = embassyMcp(registry, access, connections).handler;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => kept(new Request(input, init), owner),
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('get_record_details');
    const result = await client.callTool({
      name: 'read_notes',
      arguments: { query: 'all', target: 'owner@example.com' },
    });
    const output = result.structuredContent as Record<string, unknown>;
    expect(output).toMatchObject({
      status: 'succeeded',
      execution_id: expect.any(String),
      expires_at: new Date(NOW.getTime() + 10 * 60_000).toISOString(),
      view: {
        record_details: [
          { index: 0, state: 'loaded' },
          { index: 1, state: 'deferred' },
        ],
      },
      next_step: expect.stringContaining('get_record_details'),
    });
    const opened = await client.callTool({
      name: 'get_record_details',
      arguments: { execution_id: output.execution_id, record_index: 1 },
    });
    expect(opened.structuredContent).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'n2', body: 'Body of n2' }] },
      execution_id: expect.any(String),
    });
    expect((opened.structuredContent as Record<string, unknown>).execution_id).not.toBe(
      output.execution_id,
    );
    const missing = await client.callTool({
      name: 'get_record_details',
      arguments: { execution_id: output.execution_id, record_index: 5 },
    });
    expect(missing).toMatchObject({
      isError: true,
      structuredContent: { error: 'record_not_found' },
    });
    await client.close();
    await storage.system.connections.remove(
      idOf('user', 'owner'),
      (await storage.system.connections.list(idOf('user', 'owner'))).find(
        (c) => c.connector === 'notes',
      )!.id,
    );
  });

  test('get_attachment_download hands a 60-second link to one attachment', async () => {
    const withFiles = defineCapability({
      ...read,
      id: 'notes.files',
      toolName: 'read_filed_notes',
      keep: {
        ...read.keep!,
        files: {
          read: async (_context, _input, id, index) => ({
            record: notes.find((n) => n.id === id)!,
            file:
              index === 0
                ? {
                    filename: 'plan.txt',
                    mimeType: 'text/plain',
                    size: 4,
                    content: async () => new TextEncoder().encode('plan'),
                  }
                : null,
          }),
        },
      },
    });
    const registry = new ConnectorRegistry().add(
      defineConnector({ ...connector, id: 'notes-files', capabilities: [withFiles] }),
      {},
    );
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
      now: () => NOW,
    });
    await storage.system.connections.save({
      ownerId: idOf('user', 'owner'),
      connector: 'notes-files',
      subject: 'n-1',
      label: 'owner@notes.example',
      scopes: [],
      accessToken: await vault.seal('a', 'access:owner:notes-files:n-1'),
      refreshToken: null,
      expiresAt: null,
    });
    await allowAll('owner', 'notes.files');
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      executions: storage.system.executions,
      fetch: googleFetch,
      now: () => NOW,
    });
    const { permissions, handler } = embassyMcp(registry, access, connections);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => handler(new Request(input, init), owner),
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('get_attachment_download');
    expect(tools.map((t) => t.name)).toContain('download_attachment');
    const serverCaps = client.getServerCapabilities() as {
      extensions?: Record<string, unknown>;
    };
    expect(serverCaps.extensions?.['io.modelcontextprotocol/files']).toEqual({ downloads: true });
    expect(serverCaps.extensions?.['io.modelcontextprotocol/skills']).toEqual({});
    const result = await client.callTool({
      name: 'read_filed_notes',
      arguments: { query: 'all', target: 'owner@example.com' },
    });
    const { execution_id } = result.structuredContent as { execution_id: string };
    const got = await client.callTool({
      name: 'get_attachment_download',
      arguments: { execution_id, record_index: 0, attachment_index: 0 },
    });
    const output = got.structuredContent as {
      download_url: string;
      download_endpoint: string;
      download_token: string;
      sha256: string;
    };
    expect(output).toMatchObject({
      status: 'succeeded',
      execution_id,
      download_endpoint: `${PUBLIC_URL}/v1/attachment-download/${execution_id}`,
      data: {
        records: [
          {
            attachments: [
              {
                filename: 'plan.txt',
                media_type: 'text/plain',
                size_bytes: 4,
                sha256: output.sha256,
              },
            ],
          },
        ],
        next_cursor: null,
      },
      expires_at: new Date(NOW.getTime() + 60_000).toISOString(),
      view: { kind: 'notes.files', download_url: output.download_url },
      next_step: expect.stringContaining('within 60 seconds'),
    });
    expect(got._meta).toMatchObject({
      'io.modelcontextprotocol/files': {
        downloads: [
          {
            path: `/v1/attachment-download/${execution_id}`,
            credentials: 'include',
            headers: { 'X-Download-Token': output.download_token },
            filename: 'plan.txt',
            mimeType: 'text/plain',
            sizeBytes: 4,
            sha256: output.sha256,
          },
        ],
      },
    });
    const [page, fragment] = output.download_url.split('#');
    expect(page).toBe(`${PUBLIC_URL}/v1/attachment-download`);
    const [id, token] = fragment!.split('/');
    expect(id).toBe(execution_id);
    expect(token).toBe(output.download_token);
    const file = await permissions.download(idOf('execution', id!), token!);
    expect(new TextDecoder().decode(file.content)).toBe('plan');
    // download_attachment returns UTF-8 text attachments as a text resource over MCP (D282).
    const fetched = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: output.download_token },
    });
    expect(fetched.isError).toBeFalsy();
    expect(fetched.structuredContent).toMatchObject({
      status: 'succeeded',
      execution_id,
      filename: 'plan.txt',
      media_type: 'text/plain',
      size_bytes: 4,
      sha256: output.sha256,
      encoding: 'text',
      untrusted_content: true,
    });
    expect(fetched.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'resource',
        resource: {
          uri: `embassy://attachments/${execution_id}/plan.txt`,
          mimeType: 'text/plain',
          text: 'plan',
        },
      },
    ]);
    // Forged token and mismatched caller are refused by download_attachment.
    const forged = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: 'v1.forged.token' },
    });
    expect(forged).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_invalid' },
    });
    const otherClient = new Client({ name: 'Other', version: '1.0.0' });
    await otherClient.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) =>
          handler(new Request(input, init), {
            userId: owner.userId,
            clientId: 'https://other.example',
          }),
      }),
    );
    const wrongCaller = await otherClient.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: output.download_token },
    });
    expect(wrongCaller).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_invalid' },
    });
    await otherClient.close();
    const missing = await client.callTool({
      name: 'get_attachment_download',
      arguments: { execution_id, record_index: 0, attachment_index: 1 },
    });
    expect(missing).toMatchObject({
      isError: true,
      structuredContent: { error: 'attachment_not_found' },
    });
    await client.close();
    await storage.system.connections.remove(
      idOf('user', 'owner'),
      (await storage.system.connections.list(idOf('user', 'owner'))).find(
        (c) => c.connector === 'notes-files',
      )!.id,
    );
  });

  test('download_attachment encodes images, binary blobs, invalid UTF-8 fallback, and enforces the 2 MiB inline cap (D282)', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pdfBytes = new Uint8Array(new TextEncoder().encode('%PDF-1.7\nhello'));
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
    const largeBytes = new Uint8Array(2 * 1024 * 1024 + 16);
    largeBytes.fill(0x41);
    const files = [
      { filename: 'photo.png', mimeType: 'image/png', bytes: pngBytes },
      { filename: 'invoice.pdf', mimeType: 'application/pdf', bytes: pdfBytes },
      { filename: 'raw.txt', mimeType: 'text/plain; charset=utf-8', bytes: badUtf8 },
      { filename: 'big.bin', mimeType: 'application/octet-stream', bytes: largeBytes },
    ];
    const filed = defineCapability({
      ...read,
      id: 'notes.multi',
      toolName: 'read_multi_notes',
      keep: {
        ...read.keep!,
        files: {
          read: async (_ctx, _input, id, index) => {
            const entry = files[index];
            return {
              record: notes.find((n) => n.id === id)!,
              file: entry
                ? {
                    filename: entry.filename,
                    mimeType: entry.mimeType,
                    size: entry.bytes.byteLength,
                    content: async () => new Uint8Array(entry.bytes),
                  }
                : null,
            };
          },
        },
      },
    });
    const registry = new ConnectorRegistry().add(
      defineConnector({ ...connector, id: 'notes-multi', capabilities: [filed] }),
      {},
    );
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
      now: () => NOW,
    });
    await storage.system.connections.save({
      ownerId: idOf('user', 'owner'),
      connector: 'notes-multi',
      subject: 's1',
      label: 'owner@notes.example',
      scopes: [],
      accessToken: await vault.seal('t', 'access:owner:notes-multi:s1'),
      refreshToken: null,
      expiresAt: null,
    });
    await allowAll('owner', 'notes.multi');
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      executions: storage.system.executions,
      fetch: googleFetch,
      now: () => NOW,
    });
    const { permissions, handler } = embassyMcp(registry, access, connections);
    const client = new Client({ name: 'Test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => handler(new Request(input, init), owner),
      }),
    );
    const readRes = await client.callTool({
      name: 'read_multi_notes',
      arguments: { query: 'all', target: 'owner@example.com' },
    });
    const { execution_id } = readRes.structuredContent as { execution_id: string };
    const prepare = async (attachment_index: number) => {
      const prepared = await client.callTool({
        name: 'get_attachment_download',
        arguments: { execution_id, record_index: 0, attachment_index },
      });
      return prepared.structuredContent as { download_token: string; sha256: string };
    };

    // 0: PNG -> MCP image block
    const imgPrep = await prepare(0);
    const imgRes = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: imgPrep.download_token },
    });
    expect(imgRes.structuredContent).toMatchObject({
      encoding: 'image',
      media_type: 'image/png',
      size_bytes: pngBytes.byteLength,
      sha256: imgPrep.sha256,
    });
    expect(imgRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'image',
        mimeType: 'image/png',
        data: btoa(String.fromCharCode(...pngBytes)),
      },
    ]);

    // 1: PDF -> MCP EmbeddedResource blob
    const pdfPrep = await prepare(1);
    const pdfRes = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: pdfPrep.download_token },
    });
    expect(pdfRes.structuredContent).toMatchObject({
      encoding: 'blob',
      media_type: 'application/pdf',
    });
    expect(pdfRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'resource',
        resource: {
          uri: `embassy://attachments/${execution_id}/invoice.pdf`,
          mimeType: 'application/pdf',
          blob: btoa(String.fromCharCode(...pdfBytes)),
        },
      },
    ]);

    // 2: text/plain with invalid UTF-8 bytes -> graceful blob fallback
    const badPrep = await prepare(2);
    const badRes = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: badPrep.download_token },
    });
    expect(badRes.structuredContent).toMatchObject({
      encoding: 'blob',
      media_type: 'text/plain',
    });
    expect(badRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'resource',
        resource: {
          uri: `embassy://attachments/${execution_id}/raw.txt`,
          mimeType: 'text/plain',
          blob: btoa(String.fromCharCode(...badUtf8)),
        },
      },
    ]);

    // 3: >2 MiB -> refused inline over MCP, still downloadable via permissions.download (HTTP path)
    const bigPrep = await prepare(3);
    const bigRes = await client.callTool({
      name: 'download_attachment',
      arguments: { execution_id, download_token: bigPrep.download_token },
    });
    expect(bigRes).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_too_large' },
    });
    const bigHttp = await permissions.download(
      idOf('execution', execution_id),
      bigPrep.download_token,
    );
    expect(bigHttp.content.byteLength).toBe(largeBytes.byteLength);

    await client.close();
    await storage.system.connections.remove(
      idOf('user', 'owner'),
      (await storage.system.connections.list(idOf('user', 'owner'))).find(
        (c) => c.connector === 'notes-multi',
      )!.id,
    );
  });

  test("a capability's own words for records shown in part replace the default", async () => {
    const step = 'To read one, call find_notes again with note set to its id.';
    const find = defineCapability({
      ...read,
      id: 'notes.find',
      toolName: 'find_notes',
      keep: { ...read.keep!, details: { ...read.keep!.details!, step } },
    });
    const registry = new ConnectorRegistry().add(
      defineConnector({ ...connector, id: 'notes-find', capabilities: [find] }),
      {},
    );
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
      now: () => NOW,
    });
    await storage.system.connections.save({
      ownerId: idOf('user', 'owner'),
      connector: 'notes-find',
      subject: 'n-1',
      label: 'owner@notes.example',
      scopes: [],
      accessToken: await vault.seal('a', 'access:owner:notes-find:n-1'),
      refreshToken: null,
      expiresAt: null,
    });
    await allowAll('owner', 'notes.find');
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      executions: storage.system.executions,
      fetch: googleFetch,
      now: () => NOW,
    });
    const handler = embassyMcp(registry, access, connections).handler;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => handler(new Request(input, init), owner),
      }),
    );
    const result = await client.callTool({
      name: 'find_notes',
      arguments: { query: 'all', target: 'owner@example.com' },
    });
    expect(result.structuredContent).toMatchObject({ status: 'succeeded', next_step: step });
    await client.close();
    await storage.system.connections.remove(
      idOf('user', 'owner'),
      (await storage.system.connections.list(idOf('user', 'owner'))).find(
        (c) => c.connector === 'notes-find',
      )!.id,
    );
  });
});

describe('revoke_grant', () => {
  test('keeps the reason given as revoke_reason', async () => {
    const { permission } = await storage.system.permissions.request(
      {
        ownerId: idOf('user', 'owner'),
        holderId: idOf('user', 'stranger'),
        capability: 'calendar.events',
        terms: { scope: { from: null, to: null, titles: false } },
        termsKey: 'revoke-reason',
        purpose: 'Plan the week',
        requestedBy: null,
        requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
        askedUntil: null,
      },
      NOW,
    );
    const connection = (await storage.system.connections.list(idOf('user', 'owner')))[0]!;
    await storage.system.permissions.approve(
      permission.id,
      idOf('user', 'owner'),
      { once: false, validUntil: null, connectionIds: [connection.id] },
      NOW,
    );
    const client = await connect({ userId: idOf('user', 'stranger'), clientId: 'c' });
    const { tools } = await client.listTools();
    const revoke = tools.find((t) => t.name === 'revoke_grant')!;
    expect(revoke.inputSchema.properties).toHaveProperty('reason');
    expect(revoke.inputSchema.required).toEqual(['grant_id']);
    const ended = await client.callTool({
      name: 'revoke_grant',
      arguments: { grant_id: permission.id, reason: 'The trip is over' },
    });
    expect(ended.structuredContent).toEqual({ grant_id: permission.id, status: 'revoked' });
    expect(await storage.system.permissions.get(permission.id)).toMatchObject({
      status: 'revoked',
      endedBy: 'stranger',
      revokeReason: 'The trip is over',
    });
    // Again answers as the first did, and a request is not a grant.
    const again = await client.callTool({
      name: 'revoke_grant',
      arguments: { grant_id: permission.id, reason: 'Twice' },
    });
    expect(again.structuredContent).toEqual({ grant_id: permission.id, status: 'revoked' });
    expect((await storage.system.permissions.get(permission.id))?.revokeReason).toBe(
      'The trip is over',
    );
    const { permission: asked } = await storage.system.permissions.request(
      {
        ownerId: idOf('user', 'owner'),
        holderId: idOf('user', 'stranger'),
        capability: 'calendar.events',
        terms: { scope: { from: null, to: null, titles: true } },
        termsKey: 'revoke-request',
        purpose: 'Plan the month',
        requestedBy: null,
        requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
        askedUntil: null,
      },
      NOW,
    );
    const request = await client.callTool({
      name: 'revoke_grant',
      arguments: { grant_id: asked.id },
    });
    expect(request).toMatchObject({
      isError: true,
      structuredContent: { error: 'grant_not_found' },
    });
    expect(await storage.system.permissions.get(asked.id)).toMatchObject({ status: 'pending' });
    await client.close();
  });
});

describe('asking in the client', () => {
  /** What the fake task list added, and from which account. */
  const added: string[] = [];
  const add = defineCapability<
    Record<string, never>,
    z.ZodObject<{ text: z.ZodString }>,
    z.ZodObject<{ added: z.ZodString }>
  >({
    id: 'tasks.add',
    toolName: 'add_task',
    kind: 'document',
    effect: 'write',
    title: 'Add a task',
    description: 'Adds a task.',
    input: z.object({ text: z.string() }),
    output: z.object({ added: z.string() }),
    approval: { rule: { match: 'exact' }, asks: 'wants to add a task', purpose: 'Add a task' },
    run: async (context, input) => {
      added.push(`${context.account.label}:${input.text}`);
      return { added: input.text };
    },
  });
  const connector = defineConnector({
    id: 'tasks',
    displayName: 'Tasks',
    kinds: ['document'],
    settings: z.object({}),
    auth: {
      type: 'oauth2',
      authorizeUrl: () => 'https://tasks.example/auth',
      exchange: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
      refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
      identify: async () => ({ subject: 't-1', label: 'pair@tasks.example' }),
    },
    capabilities: [add],
  });
  let tasks: (request: Request, caller: McpCaller) => Promise<Response>;
  let asking: Permissions;

  beforeAll(async () => {
    const registry = new ConnectorRegistry().add(connector, {});
    const vault = await Vault.fromKey(Vault.generateKey());
    const connections = new Connections({
      store: storage.system.connections,
      registry,
      vault,
      publicUrl: PUBLIC_URL,
      fetch: googleFetch,
      now: () => NOW,
    });
    for (const label of ['home@tasks.example', 'work@tasks.example'])
      await storage.system.connections.save({
        ownerId: idOf('user', 'pair'),
        connector: 'tasks',
        subject: label,
        label,
        scopes: [],
        accessToken: await vault.seal('a', `access:pair:tasks:${label}`),
        refreshToken: null,
        expiresAt: null,
      });
    const access = new Access({
      log: storage.system.accessLog,
      registry,
      connections,
      fetch: googleFetch,
      now: () => NOW,
    });
    asking = new Permissions({
      store: storage.system.permissions,
      actions: storage.system.actions,
      executions: storage.system.executions,
      vault: actionVault,
      access,
      connections,
      people,
      waitMs: 0,
      now: () => NOW,
    });
    tasks = new EmbassyMcp({
      registry,
      permissions: asking,
      publicUrl: PUBLIC_URL,
      waitMs: 2_000,
      decisions: { waitFor: () => new Promise((resolve) => setTimeout(resolve, 10)) },
    }).handler();
  });

  /** A client that declared `elicitation` and answers each question with `answer`. */
  async function asked(
    caller: McpCaller,
    elicitation: { form?: Record<string, never>; url?: Record<string, never> } | null,
    answer: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) {
    const questions: Record<string, unknown>[] = [];
    const client = new Client(
      { name: 'test', version: '1' },
      {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        ...(elicitation ? { capabilities: { elicitation } } : {}),
      },
    );
    if (elicitation)
      client.setRequestHandler('elicitation/create', async (request) => {
        const params = request.params as Record<string, unknown>;
        questions.push(params);
        return (await answer(params)) as { action: 'accept' };
      });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
        fetch: (input, init) => tasks(new Request(input, init), caller),
      }),
    );
    return { client, questions };
  }

  test('asks which account an action uses, and acts from the one picked', async () => {
    await allowAll('pair', 'tasks.add');
    const { client, questions } = await asked(twoAccounts, { form: {} }, async (params) => {
      const schema = params.requestedSchema as {
        properties: { account: { oneOf: { const: string; title: string }[] } };
      };
      const work = schema.properties.account.oneOf.find((o) => o.title === 'work@tasks.example')!;
      return { action: 'accept', content: { account: work.const } };
    });
    const result = await client.callTool({
      name: 'add_task',
      arguments: { text: 'Buy milk', target: 'pair@example.com' },
    });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      mode: 'form',
      message:
        'This permission covers several of pair@example.com’s accounts. Which one should this use?',
    });
    expect(result.structuredContent).toMatchObject({ status: 'succeeded' });
    expect(added).toContain('work@tasks.example:Buy milk');
    await client.close();
  });

  test('a declined question, or a client that cannot ask, gets the accounts to name one of', async () => {
    const declined = await asked(twoAccounts, { form: {} }, async () => ({ action: 'decline' }));
    const silent = await asked(twoAccounts, null, async () => ({ action: 'cancel' }));
    for (const { client } of [declined, silent]) {
      const result = await client.callTool({
        name: 'add_task',
        arguments: { text: 'Call Sam', target: 'pair@example.com' },
      });
      expect(result.structuredContent).toMatchObject({
        status: 'account_required',
        code: 'account_required',
        stage: 'execution',
        accounts: [
          { account_id: expect.any(String), account: 'home@tasks.example' },
          { account_id: expect.any(String), account: 'work@tasks.example' },
        ],
      });
      await client.close();
    }
    expect(declined.questions).toHaveLength(1);
    expect(added.filter((a) => a.endsWith('Call Sam'))).toEqual([]);
  });

  test('offers the page to approve your own request, then answers once you decided', async () => {
    const { client, questions } = await asked(newcomer, { url: {} }, async (params) => {
      // The user opens the page, and declines it there a moment later.
      const id = String(params.url).split('/').pop()!;
      setTimeout(() => void asking.deny(idOf('user', 'newcomer'), idOf('permission', id)), 100);
      return { action: 'accept' };
    });
    const result = await client.callTool({
      name: 'add_task',
      arguments: { text: 'Water plants', target: 'newcomer@example.com' },
    });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      mode: 'url',
      message: 'Approve this request: you set this assistant to ask you first.',
      url: expect.stringMatching(`^${PUBLIC_URL}/app/requests/`),
    });
    expect(result.structuredContent).toMatchObject({ status: 'declined', terminal: true });
    await client.close();
  });

  test('a link left unopened, or a check on the same request, answers without asking', async () => {
    const { client, questions } = await asked(newcomer, { url: {} }, async () => ({
      action: 'decline',
    }));
    const args = { text: 'Feed cat', target: 'newcomer@example.com' };
    const first = await client.callTool({ name: 'add_task', arguments: args });
    expect(first.structuredContent).toMatchObject({
      status: 'waiting',
      approve_url: expect.any(String),
    });
    // Checking again follows the same request: no second question.
    const again = await client.callTool({ name: 'add_task', arguments: args });
    expect(again.structuredContent).toMatchObject({ status: 'waiting' });
    expect(questions).toHaveLength(1);
    await client.close();
  });
});

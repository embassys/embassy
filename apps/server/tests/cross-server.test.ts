/**
 * People on two Embassys servers asking each other through central's
 * federation (`embassys-tenant/1`): each server's admin registers it from the
 * admin page with an API key, the owner makes one server Public on central's
 * portal, and an assistant on `alpha` asks for the calendar of `bob@beta`.
 * Beta decides and keeps the request; alpha passes the answers back.
 */
import { idOf } from '@embassys/storage';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring, type LimitedCall } from '@embassys/core';
import {
  approvalStatement,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  lockAccountKey,
  makeSecret,
  openAccountKey,
  rootOf,
  sealTo,
  vouch,
} from '@embassys/keys';
import {
  CENTRAL_KEYS_PATH,
  CENTRAL_NAME,
  generatePrivateText,
  loadPrivate,
  sign,
  type SigningKey,
} from '@embassys/central';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { ADMIN, Browser, SECRET } from './helpers.ts';

const CENTRAL = 'https://central.test';
const API_KEY = 'emb_live_test';
const ALPHA = 'http://localhost:8787';
const BETA = 'http://127.0.0.1:8788';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

type Harness = Awaited<ReturnType<typeof testStorage>>;
const harness: Record<string, Harness> = {};
const apps: Record<string, Hono> = {};
let centralKey: SigningKey;
/** What beta's limiter was asked, and the seconds it holds a call from another server back (null lets it through). */
const askedOnBeta: LimitedCall[] = [];
let holdFederation: number | null = null;
/** Central's directory: what `GET /v1/tenants/{name}` answers. */
const listed = new Map<string, Record<string, unknown>>();
/** What central says of Embassy's releases (D147). */
const versions = { latest: null, minimum: null };
/** Reports central was sent, with the API key each came with (D144). */
const reported: { body: Record<string, any>; key: string | null }[] = [];

/** Central's side of registering (approved at once, as on staging) and of the directory. */
async function directory(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  const named = decodeURIComponent(path.split('/').at(-1)!);
  if (request.method === 'GET') {
    const entry = listed.get(named);
    return entry
      ? Response.json(entry)
      : Response.json({ error: 'tenant_not_found' }, { status: 404 });
  }
  if (request.headers.get('authorization') !== `Bearer ${API_KEY}`)
    return Response.json({ error: 'api_key_invalid' }, { status: 401 });
  const body = (await request.json()) as Record<string, string>;
  const name = request.method === 'POST' ? body.name! : named;
  const handshake = await outbound(`${body.public_url}/.well-known/embassys-tenant`);
  const stated = (await handshake.json()) as Record<string, unknown>;
  const entry = {
    name,
    display_name: stated.display_name,
    public_url: stated.public_url,
    status: 'active',
    accepts_external: stated.accepts_external,
    keys: stated.keys,
  };
  listed.set(name, entry);
  return Response.json(entry, { status: request.method === 'POST' ? 201 : 200 });
}

/** Everything the servers reach: central, each other, and Google. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === CENTRAL) {
    if (url.pathname === CENTRAL_KEYS_PATH) return Response.json(centralKeys());
    if (url.pathname.startsWith('/v1/tenants')) return directory(request);
    if (url.pathname === '/v1/versions') return Response.json(versions);
    if (url.pathname === '/v1/reports') {
      const body = (await request.json()) as Record<string, any>;
      if (!listed.has(body.reported?.server))
        return Response.json({ error: 'tenant_not_found' }, { status: 404 });
      reported.push({ body, key: request.headers.get('authorization') });
      return Response.json({ id: `r${reported.length}`, status: 'received' }, { status: 201 });
    }
  }
  const server = { [ALPHA]: apps.alpha, [BETA]: apps.beta }[url.origin];
  if (server) return server.request(request);
  // An account connected before Embassys asked to list calendars reads its main one (D242).
  if (url.pathname.endsWith('/calendarList'))
    return Response.json(
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      { status: 403 },
    );
  if (url.hostname === 'www.googleapis.com')
    return Response.json({
      items: [
        {
          id: 'e1',
          summary: 'Dentist',
          start: { dateTime: '2026-10-20T09:00:00Z' },
          end: { dateTime: '2026-10-20T10:00:00Z' },
        },
      ],
    });
  return new Response('unexpected', { status: 599 });
}

function centralKeys() {
  const now = Date.now();
  return {
    issuer: CENTRAL,
    name: CENTRAL_NAME,
    keys: [
      {
        kid: centralKey.kid,
        alg: 'ed25519',
        public_key: centralKey.publicKey,
        status: 'current',
        not_before: new Date(now - 86_400_000).toISOString(),
        not_after: new Date(now + 86_400_000).toISOString(),
      },
    ],
  };
}

/** The admin turning Public on or off on the admin page, which has central re-read the server (D162). */
async function makePublic(admin: Browser, on: boolean) {
  const answer = await admin.json(`/v1/admin/federation/public/${on ? 'on' : 'off'}`, {});
  expect(answer.status, await answer.clone().text()).toBe(200);
}

const ada = new Browser(() => apps.alpha!, ALPHA);
const bob = new Browser(() => apps.beta!, BETA);
let token: string;

/** Sets up a server as its first admin would, and registers it with central from the admin page. */
async function server(name: 'alpha' | 'beta', base: string, admin: Browser, handle: string) {
  harness[name] = await testStorage();
  ({ app: apps[name] } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET, CENTRAL_URL: CENTRAL }),
    storage: harness[name].storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound, clientIp: () => 'client' },
    // Beta would hold a call, but its limiter refuses every hold (D135).
    timing: { requestWaitMs: name === 'beta' ? 30_000 : 0 },
    security: {
      throttle: (call) => {
        if (name !== 'beta') return null;
        askedOnBeta.push(call);
        if (call.kind === 'wait') return 30;
        return call.kind === 'federation' ? holdFederation : null;
      },
    },
  }));
  const setup = await admin.json('/setup', { secret: SECRET, publicUrl: base, ...ADMIN });
  expect(setup.status, await setup.clone().text()).toBe(200);
  expect((await admin.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  expect((await admin.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  const registered = await admin.json('/v1/admin/federation', { name, apiKey: API_KEY });
  expect(registered.status, await registered.clone().text()).toBe(200);
  if (handle) await chooseHandle(admin, handle);
}

async function chooseHandle(person: Browser, handle: string) {
  const chosen = await person.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  expect(chosen.status, await chosen.clone().text()).toBe(200);
}

/** A token for an assistant called Claude, as Ada on alpha. */
async function claudeToken(): Promise<string> {
  const app = apps.alpha!;
  const registered = await app.request(`${ALPHA}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: randomToken(),
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: `${ALPHA}/mcp`,
  });
  const start = await ada.request(`/api/auth/oauth2/authorize?${params}`);
  const consent = new URL(start.headers.get('location')!, ALPHA);
  const decision = await ada.json('/api/auth/oauth2/consent', {
    accept: true,
    oauth_query: consent.search.slice(1),
  });
  const back = new URL(((await decision.json()) as { url: string }).url);
  const issued = await app.request(`${ALPHA}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      redirect_uri: CALLBACK,
      client_id,
      code_verifier: verifier,
      resource: `${ALPHA}/mcp`,
    }),
  });
  return ((await issued.json()) as { access_token: string }).access_token;
}

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent: Record<string, any>;
}

/** Calls a tool on alpha as Ada's Claude. */
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await apps.alpha!.request(`${ALPHA}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .at(-1)!
    : text;
  return (JSON.parse(data) as { result: ToolResult }).result;
}

/** Bob's pending requests on beta. */
async function pending(): Promise<Record<string, any>[]> {
  const response = await bob.request('/v1/requests?role=owner&status=pending');
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, any>[];
}

let googleAccount: string;

beforeAll(async () => {
  centralKey = await loadPrivate(await generatePrivateText());
  await server('alpha', ALPHA, ada, '');
  await server('beta', BETA, bob, 'bob');
  // Beta's admin makes it Public on the admin page (D162).
  await makePublic(bob, true);
  token = await claudeToken();
  // Bob's Google account on beta.
  const me = (await (await bob.request('/v1/me')).json()) as { id: string };
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.beta!.storage.system.settings,
  });
  googleAccount = (
    await harness.beta!.storage.system.connections.save({
      ownerId: idOf('user', me.id),
      connector: 'google',
      subject: 'g-1',
      label: 'bob@gmail.com',
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: await vault.seal('ya29.test', `access:${me.id}:google:g-1`),
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
  ).id;
  const google = await bob.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(google.status).toBe(200);
});
afterAll(async () => {
  await Promise.all(Object.values(harness).map((h) => h.close()));
});

describe('asking a person on another server', () => {
  test('the asker needs a username first', async () => {
    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked).toMatchObject({ isError: true, structuredContent: { error: 'handle_required' } });
    expect(await pending()).toEqual([]);
  });

  test('asking someone beta does not have makes nothing there', async () => {
    await chooseHandle(ada, 'ada');
    const asked = await call('read_calendar', { target: 'nobody@beta', show_titles: true });
    expect(asked.isError).toBe(true);
    expect(asked.content[0]!.text).toContain('Nobody on this server');
    // No stand-in for Ada, and so nothing of hers, until a call could ask someone (D133).
    expect(await harness.beta!.storage.accounts.byUsername('ada@alpha')).toBeNull();
  });

  test('beta keeps the request and bob approves it there; alpha passes the answer back', async () => {
    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked.isError).toBeFalsy();
    expect(asked.structuredContent).toMatchObject({
      status: 'waiting',
      terminal: false,
      owner: { handle: 'bob@beta' },
      continuation: { tool: 'read_calendar', arguments: { target: 'bob@beta' } },
    });
    const [request] = await pending();
    expect(request).toMatchObject({ id: asked.structuredContent.request_id });
    expect(JSON.stringify(request)).toContain('Ada · alpha');
    expect(JSON.stringify(request)).toContain('Claude');
    // Bob's page names her by her address there, never an email alpha claims (D139).
    const asker = await bob.request(`/app/api/requests/${request!.id}/asker`);
    expect(await asker.json()).toEqual({ name: 'Ada', address: 'ada@alpha', server: 'alpha' });

    const approved = await bob.json(`/v1/requests/${request!.id}/approve`, {
      guardrails: { before_release: false },
      bindings: { calendars: ['primary'] },
      connection_ids: [googleAccount],
      validity_days: 30,
    });
    expect(approved.status, await approved.clone().text()).toBe(201);
    const answered = await call('read_calendar', asked.structuredContent.continuation.arguments);
    expect(answered.structuredContent).toMatchObject({
      data: { records: [{ title: 'Dentist' }] },
    });
  });

  test('bob declines; alpha says so', async () => {
    const asked = await call('read_email', { target: 'bob@beta', query_search: 'invoice' });
    expect(asked.structuredContent).toMatchObject({ status: 'waiting' });
    const denied = await bob.json(`/v1/requests/${asked.structuredContent.request_id}/deny`, {});
    expect(denied.status, await denied.clone().text()).toBe(200);
    const answered = await call('read_email', asked.structuredContent.continuation.arguments);
    expect(answered.structuredContent).toMatchObject({ status: 'declined', terminal: true });
  });

  test("the person asking is no account on beta: the admin page doesn't list them", async () => {
    const admin = (await (await bob.request('/v1/admin')).json()) as {
      people: { email: string }[];
    };
    expect(admin.people.map((p) => p.email)).toEqual([ADMIN.email]);
  });

  test("beta's limiter is asked about each call from alpha, and about its email by server", async () => {
    const federation = askedOnBeta.filter((call) => call.kind === 'federation');
    expect(federation).toContainEqual({
      kind: 'federation',
      server: 'alpha',
      handle: 'ada',
      tool: 'read_calendar',
      target: 'bob',
    });
    await expect
      .poll(() => askedOnBeta.filter((call) => call.kind === 'email'))
      .toContainEqual(expect.objectContaining({ kind: 'email', server: 'alpha' }));
  });

  test("beta's limiter is asked before holding a call from alpha, by the asking server", async () => {
    expect(askedOnBeta.filter((call) => call.kind === 'wait')).toContainEqual({
      kind: 'wait',
      userId: expect.any(String),
      clientId: expect.stringMatching(/^remote:/),
      server: 'alpha',
    });
  });

  test('a call the limiter holds back makes no request on beta and tells alpha when to try again', async () => {
    const before = (await pending()).length;
    holdFederation = 30;
    try {
      const asked = await call('read_email', { target: 'bob@beta', query_search: 'receipts' });
      expect(asked).toMatchObject({
        isError: true,
        structuredContent: { error: 'rate_limited', retry_after: 30 },
      });
      expect(asked.content[0]!.text).toContain('Try again in 30 seconds');
    } finally {
      holdFederation = null;
    }
    expect(await pending()).toHaveLength(before);
  });

  test('a server made Private again refuses what it is sent', async () => {
    await makePublic(bob, false);
    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked).toMatchObject({ isError: true, structuredContent: { error: 'tenant_closed' } });
    await makePublic(bob, true);
  });
});

describe('servers and names that are not there', () => {
  test('an unknown server, one not yet approved, and a Private one are refused here', async () => {
    listed.set('gamma', { ...listed.get('beta')!, name: 'gamma', status: 'pending' });
    listed.set('delta', { ...listed.get('beta')!, name: 'delta', accepts_external: false });
    expect(
      (await call('read_calendar', { target: 'kim@nowhere', show_titles: true })).structuredContent,
    ).toEqual({
      error: 'tenant_not_found',
    });
    expect(
      (await call('read_calendar', { target: 'kim@gamma', show_titles: true })).structuredContent,
    ).toEqual({
      error: 'tenant_unavailable',
    });
    expect(
      (await call('read_calendar', { target: 'kim@delta', show_titles: true })).structuredContent,
    ).toEqual({
      error: 'tenant_closed',
    });
  });

  test('a username on this server, written with its name, stays here', async () => {
    const own = await call('read_calendar', { target: 'ada@alpha', show_titles: true });
    expect(own.isError).toBeFalsy();
    // Ada's own calendar, with no account connected yet: found here, not looked
    // up, and waiting for her to connect one (her phone's calendar needs no setup).
    expect(own.structuredContent).toMatchObject({ status: 'waiting' });
  });

  test('a call not signed by a listed server is refused', async () => {
    const response = await apps.beta!.request(`${BETA}/federation/v1/tools/read_calendar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toHaveProperty('error');
  });
});

describe('blocking and reporting across servers (D144)', () => {
  /** Bob's live grants and waiting requests from Ada, on beta. */
  async function fromAda() {
    const grants = (await (await bob.request('/v1/grants?role=owner&status=active')).json()) as {
      requester: { handle: string };
    }[];
    return {
      grants: grants.filter((g) => g.requester.handle === 'ada@alpha').length,
      pending: (await pending()).length,
    };
  }

  test('bob blocks ada@alpha: what she held ends, and she can no longer ask him', async () => {
    const waiting = await call('read_email', { target: 'bob@beta', query_search: 'tickets' });
    expect(waiting.structuredContent).toMatchObject({ status: 'waiting' });
    expect((await fromAda()).grants).toBeGreaterThan(0);

    const blocked = await bob.json('/v1/blocks', { handle: 'ada@alpha' });
    expect(blocked.status, await blocked.clone().text()).toBe(201);
    expect(await blocked.json()).toMatchObject({
      blocked: { handle: 'ada@alpha' },
      grants_revoked: expect.any(Number),
      requests_withdrawn: 1,
    });
    expect(await fromAda()).toEqual({ grants: 0, pending: 0 });
    // Following her waiting request reads as asking nobody: nothing says she was blocked.
    const followed = await call('read_email', waiting.structuredContent.continuation.arguments);
    expect(followed.isError).toBe(true);
    expect(followed.content[0]!.text).toContain('Nobody on this server');

    // Asking again reads as asking someone beta doesn't have, and leaves nothing waiting.
    const again = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toContain('Nobody on this server');
    expect(await pending()).toEqual([]);

    const list = (await (await bob.request('/v1/blocks')).json()) as { handle: string }[];
    expect(list.map((b) => b.handle)).toEqual(['ada@alpha']);
  });

  test('unblocking restores nothing, and she may ask again', async () => {
    const [{ id }] = (await (await bob.request('/v1/blocks')).json()) as [{ id: string }];
    const unblocked = await bob.request(`/v1/blocks/${id}`, { method: 'DELETE' });
    expect(unblocked.status).toBe(204);
    expect((await fromAda()).grants).toBe(0);
    const again = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(again.structuredContent).toMatchObject({ status: 'waiting' });
  });

  test('bob blocks the whole server alpha; unblocking it lets alpha ask again', async () => {
    const blocked = await bob.json('/v1/blocks/servers', { server: 'Alpha' });
    expect(blocked.status, await blocked.clone().text()).toBe(201);
    expect(await blocked.json()).toEqual({
      server: 'alpha',
      grants_revoked: 0,
      requests_withdrawn: 1,
    });
    expect(await (await bob.request('/v1/blocks/servers')).json()).toEqual({
      servers: [{ server: 'alpha', blocked_at: expect.any(String) }],
    });
    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked.content[0]!.text).toContain('Nobody on this server');
    expect(await pending()).toEqual([]);
    // Not your own server, and not a name that can't be one.
    expect((await bob.json('/v1/blocks/servers', { server: 'beta' })).status).toBe(422);
    expect((await bob.json('/v1/blocks/servers', { server: 'not a name' })).status).toBe(422);

    expect((await bob.request('/v1/blocks/servers/alpha', { method: 'DELETE' })).status).toBe(204);
    const again = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(again.structuredContent).toMatchObject({ status: 'waiting' });
  });

  test('ada blocks bob@beta on alpha: her assistant is told, and nothing reaches beta', async () => {
    const before = (await pending()).length;
    const blocked = await ada.json('/v1/blocks', { handle: 'bob@beta' });
    expect(blocked.status).toBe(201);
    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked).toMatchObject({ isError: true, structuredContent: { error: 'blocked' } });
    expect(await pending()).toHaveLength(before);
    const [{ id }] = (await (await ada.request('/v1/blocks')).json()) as [{ id: string }];
    await ada.request(`/v1/blocks/${id}`, { method: 'DELETE' });
    // And by server.
    expect((await ada.json('/v1/blocks/servers', { server: 'beta' })).status).toBe(201);
    const byServer = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(byServer.structuredContent).toEqual({ error: 'blocked' });
    await ada.request('/v1/blocks/servers/beta', { method: 'DELETE' });
  });

  test('bob reports the person behind a request; central gets who, why and a hash, never who reports', async () => {
    const [request] = await pending();
    const sent = await bob.json('/v1/reports', {
      request_id: request!.id,
      category: 'harassment',
      note: 'Keeps asking for my calendar.',
      block: true,
    });
    expect(sent.status, await sent.clone().text()).toBe(202);
    expect(await sent.json()).toEqual({ report_id: 'r1', duplicate: false, blocked: true });
    expect(reported).toEqual([
      {
        key: `Bearer ${API_KEY}`,
        body: {
          reported: { server: 'alpha', handle: 'ada' },
          category: 'harassment',
          note: 'Keeps asking for my calendar.',
          reporter: expect.stringMatching(/^[0-9a-f]{64}$/),
          capability: expect.any(String),
        },
      },
    ]);
    expect(JSON.stringify(reported)).not.toContain('bob');
    // Blocked with it: the request ended.
    expect(await pending()).toEqual([]);
    const [{ id }] = (await (await bob.request('/v1/blocks')).json()) as [{ id: string }];
    await bob.request(`/v1/blocks/${id}`, { method: 'DELETE' });
  });

  test('a report names a person or a server, and only one that exists', async () => {
    const byHandle = await bob.json('/v1/reports', { handle: 'ada@alpha', category: 'spam' });
    expect(byHandle.status).toBe(202);
    expect(await byHandle.json()).toMatchObject({ blocked: false });
    const byServer = await bob.json('/v1/reports', { server: 'alpha', category: 'scam' });
    expect(byServer.status).toBe(202);
    expect(reported.slice(1).map((r) => r.body.reported)).toEqual([
      { server: 'alpha', handle: 'ada' },
      { server: 'alpha', handle: null },
    ]);
    // The same reporter, so the same hash.
    expect(new Set(reported.map((r) => r.body.reporter)).size).toBe(1);
    // Reporting without blocking ends nothing.
    expect((await bob.request('/v1/blocks')).ok).toBe(true);
    expect(await (await bob.request('/v1/blocks')).json()).toEqual([]);

    expect((await bob.json('/v1/reports', { server: 'nowhere', category: 'spam' })).status).toBe(
      404,
    );
    expect((await bob.json('/v1/reports', { handle: 'nobody', category: 'spam' })).status).toBe(
      404,
    );
    expect((await bob.json('/v1/reports', { handle: 'bob', category: 'spam' })).status).toBe(422);
    expect(
      (await bob.json('/v1/reports', { handle: 'ada@alpha', server: 'alpha', category: 'spam' }))
        .status,
    ).toBe(422);
    expect((await bob.json('/v1/reports', { handle: 'ada@alpha', category: 'rude' })).status).toBe(
      422,
    );
  });

  test('central reads how many people a server has, signed, and nobody else can', async () => {
    const url = `${BETA}/federation/v1/admin/stats`;
    const headers = await sign('GET', url, new Uint8Array(), {
      key: centralKey,
      tenant: CENTRAL_NAME,
    });
    const answered = await apps.beta!.request(url, { headers });
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect(await answered.json()).toEqual({
      users: 1,
      guests: 0,
      software_version: expect.any(String),
    });
    expect((await apps.beta!.request(url)).status).toBe(401);
  });
});

describe('servers below central’s minimum version (D147)', () => {
  test('asking someone on one is refused with why', async () => {
    listed.set('omega', { ...listed.get('beta')!, name: 'omega', status: 'outdated' });
    const asked = await call('read_calendar', { target: 'kim@omega', show_titles: true });
    expect(asked.structuredContent).toEqual({ error: 'tenant_outdated' });
    expect(asked.content[0]!.text).toContain('outdated version of Embassy');
  });
});

describe('locked accounts across servers (D204)', () => {
  test("bob's passkey approval locks his account to a key of Ada's Claude for beta alone", async () => {
    // Bob turns on advanced protection on beta.
    const bobId = ((await (await bob.request('/v1/me')).json()) as { id: string }).id;
    const root = await rootOf(await makeSecret());
    const credentialId = await harness.beta!.addPasskey(bobId);
    const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
    const set = await bob.json('/v1/keys/root', {
      vouch_public_key: root.vouchPublicKey,
      lock_public_key: root.lock.publicKey,
      device: {
        credential_id: credentialId,
        name: 'Phone',
        public_key: device.publicKey,
        vouch: await vouch(
          root,
          deviceStatement({ userId: bobId, credentialId, publicKey: device.publicKey }),
        ),
        root_copy: await sealTo(device.publicKey, new Uint8Array(32), 'test'),
      },
    });
    expect(set.status, await set.clone().text()).toBe(201);
    expect(await (await bob.json('/v1/keys/lock', {})).json()).toEqual({ locked: 1 });

    const asked = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(asked.structuredContent).toMatchObject({ status: 'waiting' });
    const id = asked.structuredContent.request_id as string;

    // Beta knows the assistant by the public half of a key alpha derived for beta only.
    const keys = (await (await bob.request(`/v1/requests/${id}/keys`)).json()) as {
      accounts: { id: string; connection_id: string; account_key: string }[];
      agents: { id: string; public_key: string }[];
      holder_lock_key: string | null;
      owner_id: string;
      holder_id: string;
      capability: string;
    };
    expect(keys.agents).toHaveLength(1);
    expect(keys.holder_lock_key).toBeNull();
    const adaId = idOf('user', (await harness.alpha!.storage.accounts.byUsername('ada'))!.id);
    const onAlpha = await harness.alpha!.storage.system.agentKeys.list(adaId);
    expect(onAlpha.length).toBeGreaterThan(0);
    expect(onAlpha.map((k) => k.publicKey)).not.toContain(keys.agents[0]!.public_key);

    const agent = keys.agents[0]!;
    const account = keys.accounts[0]!;
    const key = await openAccountKey(
      root,
      account.account_key,
      contexts.account(bobId, account.connection_id),
    );
    const signature = await vouch(
      root,
      approvalStatement({
        permissionId: id,
        ownerId: keys.owner_id,
        holderId: keys.holder_id,
        capability: keys.capability,
        connectionIds: [account.connection_id],
        agentKeyIds: [agent.id],
        holderLockKey: null,
      }),
    );
    const approved = await bob.json(`/v1/requests/${id}/approve`, {
      guardrails: { before_release: false },
      bindings: { calendars: ['primary'] },
      connection_ids: [account.id],
      validity_days: 30,
      device_approval: {
        signature,
        accounts: [
          {
            connection_id: account.connection_id,
            held_key: null,
            copies: [
              {
                agent_key_id: agent.id,
                account_key: await lockAccountKey(
                  agent.public_key,
                  key,
                  contexts.agent(id, account.connection_id, agent.id),
                ),
              },
            ],
          },
        ],
      },
    });
    expect(approved.status, await approved.clone().text()).toBe(201);

    // Ada's Claude reads it through alpha, which sends the same child key again.
    const answered = await call('read_calendar', asked.structuredContent.continuation.arguments);
    expect(answered.structuredContent).toMatchObject({
      data: { records: [{ title: 'Dentist' }] },
    });
    const standIn = await harness.beta!.storage.accounts.byUsername('ada@alpha');
    expect(
      await harness.beta!.storage.system.agentKeys.list(idOf('user', standIn!.id)),
    ).toHaveLength(1);
  });
});

describe('pinned server keys (D205)', () => {
  /** A call to beta from "alpha", signed with `key`. */
  async function signedCall(key: SigningKey) {
    const body = new TextEncoder().encode(
      JSON.stringify({
        requester: { handle: 'ada', display_name: 'Ada' },
        assistant: { id: 'claude', name: 'Claude' },
        arguments: { target: 'bob', show_titles: true },
      }),
    );
    const url = `${BETA}/federation/v1/tools/read_calendar`;
    const headers = await sign('POST', url, body, { key, tenant: 'alpha' });
    return apps.beta!.request(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
    });
  }

  test('each server pinned the other on first contact; beta signs its answers', async () => {
    const [alphaOnBeta] = await harness.beta!.storage.system.peerKeys.keys('alpha');
    expect(alphaOnBeta).toMatchObject({ status: 'pinned' });
    expect(Object.keys(listed.get('alpha')!.keys as object).length).toBeGreaterThan(0);
    const [betaOnAlpha] = await harness.alpha!.storage.system.peerKeys.keys('beta');
    expect(betaOnAlpha).toMatchObject({ status: 'pinned', signs: true });
    // Even a refusal is signed.
    const answer = await apps.beta!.request(`${BETA}/federation/v1/tools/read_calendar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(answer.status).toBe(401);
    expect(answer.headers.get('signature-input')).toContain('keyid="beta#');
  });

  test('a key central now lists beside the pinned one is refused, and the admin trusts it or not', async () => {
    const alpha = listed.get('alpha')! as {
      keys: { kid: string; alg: string; public_key: string }[];
    };
    const real = [...alpha.keys];
    const impostor = await loadPrivate(await generatePrivateText());
    alpha.keys = [...real, { kid: impostor.kid, alg: 'ed25519', public_key: impostor.publicKey }];

    const refused = await signedCall(impostor);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'key_changed' });
    const changed = await bob.request('/v1/admin/federation/keys');
    expect(await changed.json()).toEqual({
      changed: [{ server: 'alpha', seen_at: expect.any(String) }],
    });
    // Alpha's own key still works meanwhile.
    expect(
      (await call('read_calendar', { target: 'bob@beta', show_titles: true })).isError,
    ).toBeFalsy();

    // Trusting it makes the new key the pinned one, so alpha's own is refused now.
    const trusted = await bob.json('/v1/admin/federation/keys/alpha/trust', {});
    expect(await trusted.json()).toEqual({ notice: "alpha's new key is trusted." });
    expect((await signedCall(impostor)).status).not.toBe(401);
    const cut = await call('read_calendar', { target: 'bob@beta', show_titles: true });
    expect(cut.structuredContent).toEqual({ error: 'key_changed' });

    // Back to alpha's own key once the admin trusts it again.
    alpha.keys = real;
    expect((await bob.json('/v1/admin/federation/keys/alpha/trust', {})).status).toBe(200);
    expect(
      (await call('read_calendar', { target: 'bob@beta', show_titles: true })).isError,
    ).toBeFalsy();
    expect((await bob.json('/v1/admin/federation/keys/alpha/trust', {})).status).toBe(404);
  });
});

/**
 * The hooks a deployment at scale passes (D61, D78), with fakes: a limiter
 * that refuses the kind of call a test names, a cache that records what it
 * is asked, and an observer that keeps what it hears. Without them nothing
 * changes, which every other test shows.
 */
import { idOf } from '@embassys/storage';
import { b64url, type LimitedCall } from '@embassys/core';
import { memoryCache, type Cache } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vite-plus/test';
import { createEmbassy, type ObservedEvent, type Embassy } from '../src/index.ts';
import {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  phoneSession,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const INSTALL = '3f1e8c52-7a43-4c4b-9a8e-2f6a0d7b1c90';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let token: string;
let requestId: string;
let memberId: string;

/** Every call the limiter was asked about, and which kind it refuses. */
const asked: LimitedCall[] = [];
let refuse: LimitedCall['kind'] | null = null;
let broken = false;
/** What the observer heard. */
const heard: ObservedEvent[] = [];

/** What the cache was asked, over a real in-memory cache. */
const ops: [string, string][] = [];
const inner = memoryCache();
const cache: Cache = {
  get: (key) => (ops.push(['get', key]), inner.get(key)),
  set: (key, value, ttl) => (ops.push(['set', key]), inner.set(key, value, ttl)),
  delete: (key) => (ops.push(['delete', key]), inner.delete(key)),
};

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.url === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  return new Response('unexpected', { status: 599 });
}

/** One JSON-RPC call on `/mcp` as Max's assistant, on protocol 2026-07-28. */
async function rpc(method: string, params: Record<string, unknown>) {
  const response = await app.request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        },
      },
    }),
  });
  const text = await response.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .at(-1);
  return JSON.parse(data ?? text) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
}

const of = <K extends LimitedCall['kind']>(kind: K) =>
  asked.filter((call): call is Extract<LimitedCall, { kind: K }> => call.kind === kind);

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
    },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
    security: {
      throttle: (call) => {
        asked.push(call);
        if (broken) throw new Error('limiter down');
        return call.kind === refuse ? 7.2 : null;
      },
    },
    scale: {
      cache,
      observe: (event) => {
        heard.push(event);
        // An observer that throws changes nothing.
        throw new Error('observer down');
      },
    },
  });
  app = embassy.app;
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  memberId = ((await (await member.request('/v1/me')).json()) as { id: string }).id;
  token = await assistantToken(() => app, member, CLIENT, CALLBACK);
  const session = await phoneSession(() => app, ADMIN.email, ADMIN.password);
  const connected = await app.request(`${BASE}/v1/location/devices`, {
    method: 'POST',
    headers: {
      'x-envoy-mobile-session': session,
      'x-envoy-install': INSTALL,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'Ada’s phone' }),
  });
  expect(connected.status).toBe(201);
  const waiting = await toolCall(() => app, token, 'read_location', { target: 'admin' });
  expect(waiting).toMatchObject({ status: 'waiting' });
  requestId = waiting.request_id as string;
});
afterAll(() => harness.close());
beforeEach(() => {
  heard.length = 0;
  asked.length = 0;
  ops.length = 0;
  refuse = null;
  broken = false;
});

describe('shouldThrottle', () => {
  test('at the edge, refuses before the token is checked, and sees only its hash', async () => {
    refuse = 'edge';
    const refused = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('8');
    expect(await refused.json()).toMatchObject({
      error: 'rate_limited',
      reason: 'rate_limited',
      details: { retry_after: 8 },
    });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('made-up'));
    expect(of('edge')).toEqual([{ kind: 'edge', credential: b64url(new Uint8Array(digest)) }]);
    // `/v1` too, and nothing past the edge was asked.
    expect((await member.request('/v1/me')).status).toBe(429);
    expect(asked.map((call) => call.kind)).toEqual(['edge', 'edge']);
    // The observer hears of each refusal, by kind of call only (D78).
    expect(heard).toEqual([
      { kind: 'throttled', call: 'edge', seconds: 7.2 },
      { kind: 'throttled', call: 'edge', seconds: 7.2 },
    ]);
  });

  test('on /v1, sees the caller and the route pattern', async () => {
    refuse = 'v1';
    const refused = await member.request(`/v1/grants/${requestId}`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('8');
    expect(of('v1')).toEqual([
      { kind: 'v1', method: 'GET', route: '/v1/grants/:id', userId: memberId },
    ]);
  });

  test('on an MCP tool call, answers rate_limited with retry_after', async () => {
    refuse = 'mcp.tool';
    expect(await toolCall(() => app, token, 'read_location', { target: 'admin' })).toMatchObject({
      error: 'rate_limited',
      retry_after: 8,
    });
    expect(await toolCall(() => app, token, 'list_grants', {})).toMatchObject({
      error: 'rate_limited',
    });
    expect(of('mcp.tool')).toMatchObject([
      { tool: 'read_location', userId: memberId, clientId: CLIENT, target: 'admin' },
      { tool: 'list_grants', userId: memberId, target: null },
    ]);
  });

  test('on an MCP event method, answers a JSON-RPC rate_limited error', async () => {
    refuse = 'mcp.events';
    expect((await rpc('events/list', {})).error).toMatchObject({
      code: -32029,
      data: { reason: 'rate_limited', retry_after: 8 },
    });
    expect(of('mcp.events')).toEqual([
      { kind: 'mcp.events', method: 'events/list', userId: memberId, clientId: CLIENT },
    ]);
  });

  test('under a permission, sees the grant and what it reads', async () => {
    const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
    const [device] = await harness.storage.system.connections.list(idOf('user', ownerId));
    const approved = await owner.json(`/v1/requests/${requestId}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [device!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status).toBe(201);
    asked.length = 0;
    refuse = 'grant';
    expect(await toolCall(() => app, token, 'read_location', { target: 'admin' })).toMatchObject({
      error: 'rate_limited',
      retry_after: 8,
    });
    expect(of('grant')).toEqual([
      {
        kind: 'grant',
        grantId: requestId,
        ownerId,
        holderId: memberId,
        capability: expect.any(String),
        records: 1,
        // The account the read runs on, for a limit per account.
        connectionIds: [device!.id],
      },
    ]);
  });

  test('on the sign-in paths, refuses before anything answers, and sees only a hash of the session', async () => {
    refuse = 'auth';
    const digest = async (value: string) =>
      b64url(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
      );
    const refused = await app.request(`${BASE}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: BASE,
        cookie: 'theme=dark; __Secure-better-auth.session_token=made.up',
      },
      body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }),
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('8');
    expect(refused.headers.get('x-trace-id')).toBeTruthy();
    expect(await refused.json()).toMatchObject({
      error: 'rate_limited',
      reason: 'rate_limited',
      details: { retry_after: 8 },
      trace_id: refused.headers.get('x-trace-id'),
    });
    for (const path of ['/app/login', '/login', '/auth/login', '/app/mobile/return'])
      expect((await app.request(`${BASE}${path}`)).status).toBe(429);
    const phone = await app.request(`${BASE}/auth/mobile/start`, {
      method: 'POST',
      headers: { 'x-envoy-mobile-session': 'phone-session' },
    });
    expect(phone.status).toBe(429);
    expect(of('auth')).toEqual([
      { kind: 'auth', credential: await digest('made.up') },
      ...Array(4).fill({ kind: 'auth', credential: null }),
      { kind: 'auth', credential: await digest('phone-session') },
    ]);
    // Other paths are not sign-in paths, and a preflight is never asked.
    asked.length = 0;
    expect((await member.request('/v1/me')).status).toBe(200);
    expect((await app.request(`${BASE}/app/home`, { redirect: 'manual' })).status).not.toBe(429);
    await app.request(`${BASE}/api/auth/token`, { method: 'OPTIONS' });
    expect(of('auth')).toEqual([]);
  });

  test('lets calls through when it fails', async () => {
    broken = true;
    expect((await member.request('/v1/me')).status).toBe(200);
    expect((await rpc('events/list', {})).result?.events).toBeDefined();
    expect(asked.map((call) => call.kind)).toEqual(['edge', 'v1', 'edge', 'mcp.events']);
    expect(heard).toEqual([
      { kind: 'throttle_failed', call: 'edge' },
      { kind: 'throttle_failed', call: 'v1' },
      { kind: 'throttle_failed', call: 'edge' },
      { kind: 'throttle_failed', call: 'mcp.events' },
    ]);
  });
});

describe('observe', () => {
  test('hears of a request that failed, by its route pattern only', async () => {
    const log = harness.storage.system.accessLog;
    const page = vi.spyOn(log, 'page').mockRejectedValue(new Error('database down'));
    try {
      expect((await member.request('/v1/access-log')).status).toBe(500);
    } finally {
      page.mockRestore();
    }
    expect(heard).toContainEqual({
      kind: 'request_failed',
      method: 'GET',
      route: '/v1/access-log',
    });
  });
});

describe('cache', () => {
  test('keeps the settings row, and a change deletes it', async () => {
    expect((await member.request('/v1/me')).status).toBe(200);
    const row = await harness.storage.system.settings.get('settings');
    expect(await inner.get('embassy:settings')).toBe(row);
    // The second request found it there.
    ops.length = 0;
    await member.request('/v1/me');
    expect(ops).toContainEqual(['get', 'embassy:settings']);
    expect(ops).not.toContainEqual(['set', 'embassy:settings']);

    const saved = await owner.json('/v1/admin/server', { serverName: 'Family', publicUrl: BASE });
    expect(saved.status).toBe(200);
    expect(ops).toContainEqual(['delete', 'embassy:settings']);
    await member.request('/v1/me');
    expect(await inner.get('embassy:settings')).toContain('"serverName":"Family"');
  });

  test('keeps sign-in sessions beside the database, and signing out ends them', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn('max@example.com', 'member-password-1')).status).toBe(200);
    const stored = ops.filter(([op, key]) => op === 'set' && key.startsWith('embassy:auth:'));
    expect(stored.length).toBeGreaterThan(0);
    expect((await browser.request('/v1/me')).status).toBe(200);
    expect((await browser.json('/api/auth/sign-out', {})).status).toBe(200);
    expect(ops.some(([op, key]) => op === 'delete' && key.startsWith('embassy:auth:'))).toBe(true);
    expect((await browser.request('/v1/me')).status).toBe(401);
  });

  test('never holds a permission', async () => {
    await toolCall(() => app, token, 'read_location', { target: 'admin' });
    await member.request(`/v1/grants/${requestId}`);
    const values = await Promise.all(ops.map(([, key]) => inner.get(key)));
    expect(values.some((value) => value?.includes(requestId))).toBe(false);
  });
});

describe('runJobs', () => {
  test('says when something is next due', async () => {
    const before = await embassy.runJobs();
    // A new ask waits for its owner, so it lapses at a known time.
    await member.json(`/v1/grants/${requestId}/revoke`, {});
    const waiting = await toolCall(() => app, token, 'read_location', { target: 'admin' });
    const pending = await harness.storage.system.permissions.get(
      idOf('permission', waiting.request_id as string),
    );
    expect(pending?.status).toBe('pending');
    const report = await embassy.runJobs();
    expect(report.nextDueAt).toBeInstanceOf(Date);
    expect(report.nextDueAt!.getTime()).toBeLessThanOrEqual(pending!.requestExpiresAt.getTime());
    expect(before).toHaveProperty('nextDueAt');
    // Each run is observed with how long it took and the same next due time.
    const runs = heard.filter((event) => event.kind === 'jobs');
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ failed: false, nextDueAt: report.nextDueAt });
    expect(runs[1]!.kind === 'jobs' && runs[1]!.ms).toBeGreaterThanOrEqual(0);
  });
});

describe('routes of the deployment', () => {
  test('come after /health and the limits at the edge, and before the server’s own routes', async () => {
    const own = await testStorage();
    try {
      const told: (string | null)[] = [];
      const refusing = new Set<LimitedCall['kind']>(['auth']);
      const deployed = await createEmbassy({
        secret: SECRET,
        storage: own.storage,
        platform: {
          fetchClientMetadata: (input) => outbound(input as Request),
          clientIp: () => 'from the port',
        },
        security: { throttle: (call) => (refusing.has(call.kind) ? 3 : null) },
        hooks: {
          routes: (routes, ctx) => {
            told.push(ctx.publicUrl);
            routes.get('/', (c) => c.text(`landing for ${ctx.clientIp(c)}`));
            routes.get('/health', (c) => c.text('not the health check'));
            routes.get('/auth/broker', (c) => c.text('signed in elsewhere'));
            routes.get('/mcp', (c) => c.text('not the MCP endpoint'));
            // A route that hands the request on reaches the server's own.
            routes.get('/assets/*', (_c, next) => next());
          },
        },
      });
      // A server set up in the app has no fixed address to tell.
      expect(told).toEqual([null]);
      const home = await deployed.app.request(`${BASE}/`);
      expect(await home.text()).toBe('landing for from the port');
      expect(await (await deployed.app.request(`${BASE}/health`)).json()).toMatchObject({
        status: 'ok',
      });
      expect((await deployed.app.request(`${BASE}/auth/broker`)).status).toBe(429);
      refusing.add('edge');
      const mcp = await deployed.app.request(`${BASE}/mcp`, { headers: { origin: BASE } });
      expect(mcp.status).toBe(429);
      expect(mcp.headers.get('access-control-allow-origin')).toBe('*');
      expect((await deployed.app.request(`${BASE}/assets/none.css`)).status).toBe(404);
    } finally {
      await own.close();
    }
  });
});

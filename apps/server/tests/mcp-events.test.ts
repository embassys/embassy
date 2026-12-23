/**
 * MCP events (D60): an assistant
 * on protocol 2026-07-28 subscribes a webhook to its request, the callback
 * echoes a signed challenge, and the status is sent now and on each change,
 * signed with Standard Webhooks. And the `embassys-access` skill the server
 * serves over MCP.
 */
import { idOf } from '@embassys/storage';
import { SKILL_URI, skillManifest } from '@embassys/mcp';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { DEFAULT_LIMITS } from '../src/default-limiter.ts';
import { uuid5 } from '../src/mcp-events.ts';
import { createEmbassy, type Embassy } from '../src/index.ts';
import {
  CallbackError,
  callbackUrl,
  isPublicAddress,
  signedHeaders,
  signingKey,
  type PostWebhook,
} from '../src/webhooks.ts';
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
import { testStorage } from '@embassys/storage-postgres/testing';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const HOOK = 'https://hooks.example/embassy';
const INSTALL = '3f1e8c52-7a43-4c4b-9a8e-2f6a0d7b1c90';
const KEY = new Uint8Array(32).fill(115);
const WHSEC = `whsec_${btoa(String.fromCharCode(...KEY))}`;

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let token: string;

/** What the webhook was sent, and whether it echoes challenges. */
const posted: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] =
  [];
let echo = true;
let status = 200;
/** How the server waits for a quick retry: at once, so what is not due yet waits for the job. */
let sleep = async (_ms: number) => {};
/** How many sends to refuse before taking them. */
let failures = 0;

const post: PostWebhook = async (url, body, headers) => {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  // Checks the signature as a receiver would.
  const expected = await signedHeaders(
    WHSEC,
    headers['webhook-id']!,
    headers['x-mcp-subscription-id']!,
    body,
    Number(headers['webhook-timestamp']),
  );
  expect(headers['webhook-signature']).toBe(expected['webhook-signature']);
  posted.push({ url, body: parsed, headers });
  if (parsed.type !== 'verification' && failures > 0) {
    failures--;
    return { status: 503, body: '' };
  }
  if (parsed.type === 'verification')
    return echo
      ? { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) }
      : { status: 200, body: '{}' };
  return { status, body: '' };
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

/** One JSON-RPC call on `/mcp` as Max's assistant, on `version`, declaring `capabilities`. */
async function rpc(
  method: string,
  params: Record<string, unknown>,
  version = '2026-07-28',
  capabilities: Record<string, unknown> = {},
): Promise<{
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}> {
  const modern = version >= '2026-07-28';
  const response = await app.request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version,
      ...(modern ? { 'mcp-method': method } : {}),
      // A resource read names its resource in a header too.
      ...(modern && method === 'resources/read' ? { 'mcp-name': String(params.uri) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: modern
        ? {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientCapabilities': capabilities,
              'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
            },
          }
        : params,
    }),
  });
  const text = await response.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .at(-1);
  return JSON.parse(data ?? text) as Awaited<ReturnType<typeof rpc>>;
}

/** What the webhook got since the last look, besides challenges. */
async function events(): Promise<Record<string, unknown>[]> {
  await embassy.idle();
  const out = posted.filter((p) => p.body.type !== 'verification').map((p) => p.body);
  posted.length = 0;
  return out;
}

const subscribe = (request_id: string, extra: Record<string, unknown> = {}) =>
  rpc('events/subscribe', {
    name: 'permission.updated',
    arguments: { request_id },
    delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
    cursor: null,
    ...extra,
  });

let requestId: string;

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
      postWebhook: post,
    },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
    testing: { sleep: (ms) => sleep(ms) },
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
  const asked = await toolCall(() => app, token, 'read_location', { target: 'admin' });
  expect(asked).toMatchObject({ status: 'waiting' });
  requestId = asked.request_id as string;
});
afterAll(() => harness.close());

describe('MCP events', () => {
  test('are advertised on server/discover and listed', async () => {
    const discovered = await rpc('server/discover', {});
    expect(discovered.result?.capabilities).toMatchObject({
      events: {},
      extensions: { 'ai.embassys/events': {}, 'io.modelcontextprotocol/events': {} },
    });
    const listed = await rpc('events/list', {});
    expect(
      (listed.result!.events as { name: string; delivery: string[] }[]).map((e) => [
        e.name,
        e.delivery,
      ]),
    ).toEqual([
      ['permission.updated', ['webhook']],
      ['execution.updated', ['webhook']],
    ]);
  });

  test('are not served to 2025-era clients', async () => {
    const legacy = await rpc('events/list', {}, '2025-06-18');
    expect(legacy.error?.code).toBe(-32601);
  });

  test('refuse what is not theirs or not well formed, with the extension’s codes', async () => {
    expect((await subscribe(crypto.randomUUID())).error).toMatchObject({ code: -32012 });
    expect(
      (
        await rpc('events/subscribe', {
          name: 'execution.updated',
          arguments: { execution_id: crypto.randomUUID() },
          delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
        })
      ).error,
    ).toMatchObject({ code: -32012, message: 'Event access unavailable' });
    expect((await subscribe('not-a-uuid')).error).toMatchObject({ code: -32602 });
    expect(
      (
        await rpc('events/subscribe', {
          name: 'grant.updated',
          arguments: { request_id: requestId },
          delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
        })
      ).error,
    ).toMatchObject({ code: -32014 });
    expect(
      (
        await subscribe(requestId, {
          delivery: { mode: 'webhook', url: 'http://hooks.example', secret: WHSEC },
        })
      ).error,
    ).toMatchObject({ code: -32602, data: { reason: 'invalid_url' } });
    expect(
      (await subscribe(requestId, { delivery: { mode: 'webhook', url: HOOK, secret: 'whsec_x' } }))
        .error,
    ).toMatchObject({ code: -32602, data: { reason: 'invalid_secret' } });
    expect((await subscribe(requestId, { cursor: 'c' })).error).toMatchObject({ code: -32602 });
    echo = false;
    expect((await subscribe(requestId)).error).toMatchObject({
      code: -32015,
      message: 'CallbackEndpointError',
      data: { reason: 'challenge_failed' },
    });
    echo = true;
    posted.length = 0;
  });

  test('send the status now, then each change, signed', async () => {
    const subscribed = await subscribe(requestId, { ttlMs: 60_000 });
    expect(subscribed.result).toMatchObject({ cursor: null, truncated: false });
    const id = subscribed.result!.id as string;
    // The subscription's ID: the person, the assistant, the event, the request and the callback.
    const maxId = ((await (await member.request('/v1/me')).json()) as { id: string }).id;
    const clientId = (await harness.storage.system.permissions.get(idOf('permission', requestId)))!
      .requestedBy;
    expect(id).toBe(
      await uuid5(
        '6ba7b811-9dad-11d1-80b4-00c04fd430c8',
        JSON.stringify([maxId, clientId, 'permission.updated', requestId, HOOK]),
      ),
    );
    expect(
      new Date(subscribed.result!.refreshBefore as string).getTime() - Date.now(),
    ).toBeLessThanOrEqual(60_000);
    const [first, ...more] = await events();
    expect(more).toEqual([]);
    expect(first).toEqual({
      eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/),
      name: 'permission.updated',
      timestamp: expect.any(String),
      cursor: null,
      data: { request_id: requestId, status: 'pending' },
    });
    // Subscribing again refreshes it, and sends nothing new.
    expect((await subscribe(requestId)).result?.id).toBe(id);
    expect(await events()).toEqual([]);

    const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
    const [device] = await harness.storage.system.connections.list(idOf('user', ownerId));
    const approved = await owner.json(`/v1/requests/${requestId}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [device!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status).toBe(201);
    expect(await events()).toMatchObject([{ data: { request_id: requestId, status: 'active' } }]);
    await embassy.runJobs();
    expect(await events()).toEqual([]);
  });

  test('a failed send is tried again, and unsubscribing stops them', async () => {
    status = 503;
    const revoked = await member.json(`/v1/grants/${requestId}/revoke`, {});
    expect(await revoked.json()).toMatchObject({ status: 'revoked' });
    expect(await events()).toMatchObject([{ data: { status: 'revoked' } }]);
    status = 200;
    // Due again in 5 seconds; the next run sends it.
    const [delivery] = await harness.storage.system.mcpDeliveries.claim(
      new Date(Date.now() + 10_000),
      new Date(),
      10,
    );
    expect(delivery).toBeDefined();
    await embassy.runJobs();
    expect(await events()).toMatchObject([{ data: { status: 'revoked' } }]);
    expect(
      (
        await rpc('events/unsubscribe', {
          name: 'permission.updated',
          arguments: { request_id: requestId },
          delivery: { mode: 'webhook', url: HOOK },
        })
      ).result,
    ).toEqual(expect.objectContaining({}));
    const live = await harness.storage.system.mcpSubscriptions.due(new Date(), 10);
    expect(live).toEqual([]);
  });
  test('a send that failed is tried again 5 seconds on, after the response', async () => {
    const asked = await toolCall(() => app, token, 'read_location', { target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting' });
    sleep = (ms) => new Promise((done) => setTimeout(done, ms + 50));
    failures = 1;
    const started = Date.now();
    expect((await subscribe(asked.request_id as string)).result).toMatchObject({ cursor: null });
    const [failed, received, ...more] = await events();
    sleep = async () => {};
    expect(more).toEqual([]);
    expect(received).toEqual(failed);
    expect(received).toMatchObject({ data: { request_id: asked.request_id, status: 'pending' } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
  }, 20_000);

  test('its person sees what their assistant is told of, and can stop it (D160)', async () => {
    const credentials = (await (await member.request('/v1/credentials')).json()) as {
      id: string;
      client_id: string;
    }[];
    const assistant = credentials.find((c) => c.client_id === CLIENT)!.id;
    const path = `/v1/credentials/${assistant}/subscriptions`;
    const live = (await (await member.request(path)).json()) as Record<string, unknown>[];
    expect(live).toEqual([
      {
        id: expect.any(String),
        event: 'permission.updated',
        resource_id: expect.any(String),
        callback_host: 'hooks.example',
        created_at: expect.any(String),
        expires_at: expect.any(String),
      },
    ]);
    // Nobody else's assistant: not even an admin sees or stops it.
    expect((await owner.request(path)).status).toBe(404);
    expect(
      (await owner.request(`${path}/${String(live[0]!.id)}`, { method: 'DELETE' })).status,
    ).toBe(404);
    const stopped = await member.request(`${path}/${String(live[0]!.id)}`, { method: 'DELETE' });
    expect(stopped.status).toBe(204);
    expect(await (await member.request(path)).json()).toEqual([]);
    expect(
      (await member.request(`${path}/${String(live[0]!.id)}`, { method: 'DELETE' })).status,
    ).toBe(404);
  });
});

describe('MCP events for a client that declares the specification’s extension (D266)', () => {
  const standard = (method: string, params: Record<string, unknown>) =>
    rpc(method, params, '2026-07-28', { extensions: { 'io.modelcontextprotocol/events': {} } });
  const url = `${HOOK}/standard`;
  const subscription = (extra: Record<string, unknown> = {}) => ({
    name: 'permission.updated',
    arguments: { request_id: requestId },
    delivery: { mode: 'webhook', url, secret: WHSEC },
    cursor: null,
    ...extra,
  });

  test('refuse with its codes', async () => {
    expect(
      (
        await standard(
          'events/subscribe',
          subscription({ arguments: { request_id: crypto.randomUUID() } }),
        )
      ).error,
    ).toMatchObject({ code: -32024, message: 'Event access unavailable' });
    expect(
      (await standard('events/subscribe', subscription({ name: 'grant.updated' }))).error,
    ).toMatchObject({ code: -32023, data: { kind: 'event' } });
    expect(
      (
        await standard(
          'events/subscribe',
          subscription({ delivery: { mode: 'push', url, secret: WHSEC } }),
        )
      ).error,
    ).toMatchObject({ code: -32026, data: { feature: 'deliveryMode', value: 'push' } });
    expect(
      (
        await standard(
          'events/subscribe',
          subscription({
            delivery: { mode: 'webhook', url: 'http://hooks.example', secret: WHSEC },
          }),
        )
      ).error,
    ).toMatchObject({ code: -32602, data: { reason: 'invalid_url' } });
    echo = false;
    expect((await standard('events/subscribe', subscription())).error).toMatchObject({
      code: -32027,
      message: 'CallbackEndpointError',
      data: { reason: 'challenge_failed' },
    });
    echo = true;
    // A client that does not declare it keeps the draft's codes.
    expect(
      (await rpc('events/subscribe', subscription({ name: 'grant.updated' }))).error,
    ).toMatchObject({ code: -32014 });
  });

  test('subscribe as the draft does, and unsubscribe by the URL alone', async () => {
    const subscribed = await standard('events/subscribe', subscription({ ttlMs: null }));
    expect(subscribed.result).toMatchObject({
      resultType: 'complete',
      id: expect.any(String),
      refreshBefore: expect.any(String),
      cursor: null,
      truncated: false,
    });
    const unsubscribe = (delivery: Record<string, unknown>) =>
      standard('events/unsubscribe', {
        name: 'permission.updated',
        arguments: { request_id: requestId },
        delivery,
      });
    expect((await unsubscribe({ mode: 'push', url })).error).toMatchObject({ code: -32026 });
    expect((await unsubscribe({ url })).result).toMatchObject({ resultType: 'complete' });
    const stopped = await harness.storage.system.mcpSubscriptions.get(
      idOf('mcpSubscription', subscribed.result!.id as string),
    );
    expect(stopped?.stoppedAt).toBeInstanceOf(Date);
    await embassy.idle();
    posted.length = 0;
  });
});

describe('test POSTs to a webhook (D136)', () => {
  test('ask the limiter first, and a refusal sends none', async () => {
    const limits = Object.fromEntries(
      Object.entries(DEFAULT_LIMITS).map(([name, value]) => [name, String(value)]),
    );
    // Max's assistant has checked its callback a few times this hour already.
    await owner.json('/v1/admin/limits', { ...limits, webhookTestsPerHour: '1' });
    posted.length = 0;
    const refused = await subscribe(requestId, {
      delivery: { mode: 'webhook', url: `${HOOK}/other`, secret: WHSEC },
    });
    expect(refused.error).toMatchObject({
      code: -32029,
      data: { reason: 'rate_limited', retry_after: expect.any(Number) },
    });
    expect(posted).toEqual([]);
    await owner.json('/v1/admin/limits', limits);
    expect(
      (
        await subscribe(requestId, {
          delivery: { mode: 'webhook', url: `${HOOK}/other`, secret: WHSEC },
        })
      ).result,
    ).toBeDefined();
    expect(posted.map((p) => p.body.type)).toContain('verification');
  });
});

describe('the MCP skill', () => {
  test('is advertised, listed, got by its URI and read, on every protocol', async () => {
    const manifest = {
      uri: SKILL_URI,
      frontmatter: {
        name: 'embassys-access',
        description: expect.stringContaining('with their permission through Embassys'),
      },
      resources: [
        {
          uri: SKILL_URI,
          digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          size: expect.any(Number),
        },
      ],
    };
    // The skill names the tools this server offers, each in the words its connector gives (D101).
    const read = await rpc('resources/read', { uri: SKILL_URI });
    const text = (read.result!.contents as { text: string }[])[0]!.text;
    expect(text).toContain('`read_email` (a Lucene search in `query_search`)');
    expect(await skillManifest(text)).toEqual(manifest);
    const discovered = await rpc('server/discover', {});
    expect(discovered.result?.capabilities).toMatchObject({
      extensions: { 'io.modelcontextprotocol/skills': {}, 'ai.embassys/events': {} },
    });
    // The size is of the bytes resources/read serves.
    expect(((await skillManifest(text)).resources as { size: number }[])[0]!.size).toBe(
      new TextEncoder().encode(text).byteLength,
    );
    // As every list and read on 2026-07-28: complete, and kept by nobody (D290).
    for (const method of ['skills/list', 'skills/get'])
      expect((await rpc(method, { uri: SKILL_URI })).result).toMatchObject({
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
      });
    for (const version of ['2026-07-28', '2025-06-18']) {
      expect((await rpc('skills/list', {}, version)).result?.skills).toEqual([manifest]);
      expect((await rpc('skills/get', { uri: SKILL_URI }, version)).result?.skill).toEqual(
        manifest,
      );
      expect((await rpc('resources/read', { uri: SKILL_URI }, version)).result).toMatchObject({
        contents: [{ uri: SKILL_URI, mimeType: 'text/markdown', text }],
      });
    }
    expect((await rpc('skills/get', { uri: 'skill://unknown/SKILL.md' })).error).toMatchObject({
      code: -32602,
      message: 'Unknown skill URI',
    });
    expect((await rpc('skills/list', { cursor: 'next' })).error).toMatchObject({ code: -32602 });
  });
});

describe('webhooks', () => {
  test('sign with Standard Webhooks, to the exact bytes', async () => {
    const headers = await signedHeaders(WHSEC, 'evt_123', 'sub_456', '{"text":"Café"}', 123456);
    expect(headers).toMatchObject({
      'webhook-id': 'evt_123',
      'webhook-timestamp': '123456',
      'webhook-signature': 'v1,5am+h4Z7YJcoBkrdJp3O8sNlWsRpGAu7z/9xyIbUDcs=',
      'x-mcp-subscription-id': 'sub_456',
      // Named, since some receivers' edges refuse a request that names no client.
      'user-agent': 'Embassy-Webhooks/1',
    });
  });

  test('take only HTTPS callbacks without credentials or fragments, and real secrets', () => {
    for (const url of [
      'http://example.com',
      'https://u:p@example.com',
      'https://example.com/#token',
      'https://example.com/\nheader',
      'https://example.com:0',
    ])
      expect(() => callbackUrl(url)).toThrow(CallbackError);
    expect(callbackUrl('https://Example.com/a')).toBe('https://example.com/a');
    for (const secret of ['bad', 'whsec_!!!', `whsec_${btoa('x')}`])
      expect(() => signingKey(secret)).toThrow(CallbackError);
  });

  test('reach only public addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '::1',
      '169.254.169.254',
      '10.0.0.1',
      '192.168.0.1',
      '100.64.0.1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '2002:c000:0204::1',
      '2001:0:4136:e378::1',
      '2001:db8::1',
      '0.0.0.0',
      '224.0.0.1',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])
      expect(isPublicAddress(ip), ip).toBe(true);
  });

  test('name subscriptions with UUID version 5, as Python', async () => {
    expect(await uuid5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'https://example.com')).toBe(
      '4fd35a71-71ef-5a55-a9d9-aa75c889a6d0',
    );
  });
});

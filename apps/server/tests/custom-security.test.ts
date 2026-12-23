/**
 * What keeps custom connectors safe from their own developers (D214, D221):
 * a connector is named after its developer's username, names that read the
 * same as tool names cannot both be held, publishing is limited per person,
 * the apps' connect API never starts a custom connector, a custom action
 * refuses a target, and `localhost.` is localhost; and a custom connector's
 * calls reach only public https addresses, each redirect checked (D243).
 */
import { sha256 } from '@embassys/connector-manifest';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { PUBLISHES_PER_HOUR } from '../src/routes/developers.ts';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { MAX_REDIRECTS, publicOnly } from '../src/custom-connectors.ts';
import { BlockedAddress, privateHost } from '../src/webhooks.ts';
import { allowReads, assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const KEY = 'ky_0123456789abcdef';
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

const DOCUMENT = JSON.stringify({
  openapi: '3.1.0',
  servers: [{ url: 'https://api.keyed.example/v1' }],
  paths: {
    '/me': { get: { operationId: 'me' } },
    '/zones': {
      get: {
        operationId: 'zones',
        parameters: [{ name: 'name', in: 'query', schema: { type: 'string' } }],
      },
    },
  },
});
let SHA = '';

const file = (name: string, version: string, header = 'X-Api-Key') => `
manifest: embassy.connector/1
name: '${name}'
version: ${version}
title: Keyed
apis:
  keyed: { openapi: keyed.json, sha256: ${SHA}, operations: [me, zones] }
auth:
  type: api_key
  label: Keyed API token
  send: { in: header, name: ${header}, value: key }
  identify: { call: keyed.me, subject: response.id, label: response.email }
tools:
  - name: list_zones
    title: List zones
    description: Lists the zones on the account whose name contains the text.
    effect: read
    call: keyed.zones
    input:
      name: { type: string, maxLength: 100, description: Text in the zone's name }
    with: { name: input.name }
    items: response.zones
    output:
      record: { id: { type: string, maxLength: 64 } }
      map: { id: item.id }
    release: ['true']
`;

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.pathname === '/v1/me') return Response.json({ id: 'acct-1', email: 'ops@acme.example' });
  if (url.pathname === '/v1/zones') return Response.json({ zones: [{ id: 'z1' }] });
  return new Response('unexpected', { status: 599 });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);
let developer: Browser;
let other: Browser;

async function join(email: string, handle: string): Promise<Browser> {
  const page = await admin.json('/v1/admin/invites', { email, role: 'member' });
  const link = await linkOf(page);
  const browser = new Browser(() => app);
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: email.split('@')[0],
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  const named = await browser.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  expect(named.status).toBe(200);
  return browser;
}

const publish = (who: Browser, name: string, version: string, header?: string) =>
  who.json('/v1/dev/connectors', {
    file: file(name, version, header),
    documents: { keyed: { text: DOCUMENT } },
  });

beforeAll(async () => {
  SHA = await sha256(new TextEncoder().encode(DOCUMENT));
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(admin);
  await admin.json('/v1/admin/custom-connectors', { mode: 'on' });
  developer = await join('dev@example.com', 'acme');
  other = await join('bo@example.com', 'acme_keyed');
});
afterAll(() => harness.close());

describe('names and limits', () => {
  test('a connector is named after its developer’s username, and never as a service of the server', async () => {
    const theirs = await publish(developer, '@acme_keyed/keyed', '1.0.0');
    expect(theirs.status).toBe(403);
    expect(await theirs.json()).toMatchObject({ reason: 'namespace_not_yours' });
    const builtIn = await publish(developer, '@acme/gmail', '1.0.0');
    expect(builtIn.status).toBe(422);
    expect((await publish(developer, '@acme/keyed', '1.0.0')).status).toBe(201);
  });

  test('two names that read the same as tool names cannot both be held', async () => {
    expect((await publish(other, '@acme_keyed/zones', '1.0.0')).status).toBe(201);
    const same = await publish(developer, '@acme/keyed-zones', '1.0.0');
    expect(same.status).toBe(409);
    expect(await same.json()).toMatchObject({ reason: 'name_taken' });
  });

  test('a key cannot go in a header the platform or the server sets', async () => {
    const accept = await publish(developer, '@acme/accepting', '1.0.0', 'Accept');
    expect(accept.status).toBe(422);
  });

  test('checks and publishes are limited per person and hour', async () => {
    const bad = { file: 'manifest: nope', documents: {} };
    let status = 0;
    for (let i = 0; i <= PUBLISHES_PER_HOUR + 1 && status !== 429; i++)
      status = (await other.json('/v1/dev/check', bad)).status;
    expect(status).toBe(429);
  });
});

describe('connecting and running', () => {
  test('the apps’ connect API never starts a custom connector', async () => {
    const started = await developer.json('/v1/connections/start', {
      connector_slug: 'acme_keyed_document',
      redirect_uri: 'http://localhost:8787/app/connections/callback',
    });
    expect(started.status).toBe(404);
  });

  test('a custom action runs only on the caller’s own accounts', async () => {
    expect(
      (await developer.json('/v1/connections/key', { connector: '@acme/keyed', key: KEY })).status,
    ).toBe(200);
    await allowReads(developer);
    const token = await assistantToken(() => app, developer, CLIENT, CALLBACK);
    const run = (input: Record<string, unknown>) =>
      toolCall(() => app, token, 'run_action', {
        action: '@acme/keyed.list_zones',
        version: '1.0.0',
        ...input,
      });
    expect(await run({ input: { name: 'x' } })).not.toHaveProperty('error');
    expect(await run({ input: { name: 'x', target: 'bo@example.com' } })).toMatchObject({
      error: 'invalid_input',
    });
  });

  test('localhost with a trailing dot is localhost', () => {
    expect(privateHost('localhost.')).toBe(true);
    expect(privateHost('api.localhost.')).toBe(true);
    expect(privateHost('api.example.com.')).toBe(false);
  });
});

describe('a custom connector’s calls reach only public https addresses (D243)', () => {
  /** A provider that answers each address from `answers`, recording what it was sent. */
  function provider(answers: Record<string, () => Response>) {
    const sent: { url: string; method: string; headers: Headers; body: string | null }[] = [];
    const fetch = async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.redirect, 'redirects are followed by publicOnly, never by fetch').toBe(
        'manual',
      );
      sent.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: request.body ? await request.text() : null,
      });
      const answer = answers[request.url];
      return answer ? answer() : new Response('not here', { status: 404 });
    };
    return { sent, call: publicOnly(fetch) };
  }
  const moved =
    (location: string, status = 302) =>
    () =>
      new Response(null, { status, headers: { location } });

  test('a redirect to a private, local or http address is refused before anything is sent there', async () => {
    for (const location of [
      'https://127.0.0.1/admin',
      'https://localhost/',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'http://api.keyed.example/v1/me',
    ]) {
      const { sent, call } = provider({ 'https://api.keyed.example/v1/me': moved(location) });
      await expect(call('https://api.keyed.example/v1/me'), location).rejects.toMatchObject({
        reason: 'provider_configuration_error',
      });
      expect(sent.map((s) => s.url)).toEqual(['https://api.keyed.example/v1/me']);
    }
  });

  test('a name the platform finds a private address for is refused as a blocked address', async () => {
    const call = publicOnly(async () => {
      throw new TypeError('fetch failed', { cause: new BlockedAddress('rebound.example') });
    });
    await expect(call('https://rebound.example/')).rejects.toMatchObject({
      reason: 'provider_configuration_error',
      detail: 'blocked address rebound.example',
    });
  });

  test('a public redirect is followed, credentials kept only on the same origin', async () => {
    const { sent, call } = provider({
      'https://api.keyed.example/v1/me': moved('/v1/me2', 307),
      'https://api.keyed.example/v1/me2': moved('https://cdn.keyed.example/me', 308),
      'https://cdn.keyed.example/me': () => new Response('{"ok":true}'),
    });
    const response = await call('https://api.keyed.example/v1/me', {
      method: 'POST',
      body: '{"a":1}',
      headers: { authorization: 'Bearer ky', 'content-type': 'application/json' },
    });
    expect(await response.json()).toEqual({ ok: true });
    expect(sent.map((s) => [s.url, s.method, s.body, s.headers.get('authorization')])).toEqual([
      ['https://api.keyed.example/v1/me', 'POST', '{"a":1}', 'Bearer ky'],
      ['https://api.keyed.example/v1/me2', 'POST', '{"a":1}', 'Bearer ky'],
      ['https://cdn.keyed.example/me', 'POST', '{"a":1}', null],
    ]);
  });

  test('a 303 is followed as a GET without a body, and redirects are limited', async () => {
    const { sent, call } = provider({
      'https://api.keyed.example/v1/me': moved('https://api.keyed.example/v1/done', 303),
      'https://api.keyed.example/v1/done': () => new Response('done'),
    });
    await call('https://api.keyed.example/v1/me', { method: 'POST', body: 'x' });
    expect(sent.at(-1)).toMatchObject({ method: 'GET', body: null });

    const loop = provider({ 'https://api.keyed.example/loop': moved('/loop') });
    await expect(loop.call('https://api.keyed.example/loop')).rejects.toMatchObject({
      reason: 'upstream_error',
    });
    expect(loop.sent).toHaveLength(MAX_REDIRECTS + 1);
  });

  test('a call that asks for redirect: manual gets the redirect itself', async () => {
    const { sent, call } = provider({
      'https://api.keyed.example/v1/me': moved('https://127.0.0.1/'),
    });
    const response = await call('https://api.keyed.example/v1/me', { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(sent).toHaveLength(1);
  });
});

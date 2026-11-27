/**
 * The key that signs assistants' access tokens is replaced every 90 days, and
 * the old one stays in the JWKS for 30 more (D229): a token it signed just
 * before still works at `/mcp` just after, the next token is signed by the new
 * key, and the old key leaves the JWKS once its grace period is over. The
 * clock is faked (the date only; timers run as usual).
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test, vi } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const start = Date.now();

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === CLIENT)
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

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(new Browser(() => app));
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(async () => {
  vi.useRealTimers();
  await harness.close();
});

/** The clock at `ms` after the test started. */
const at = (ms: number) => vi.setSystemTime(start + ms);

/** The admin signs in (a session made now, by the faked clock) and an assistant signs in as them. */
async function accessToken(): Promise<string> {
  const browser = new Browser(() => app);
  expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  const mcp = `${BASE}/mcp`;
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: mcp,
  });
  let back = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  if (!back.searchParams.has('code')) {
    const decided = (await (
      await browser.json('/api/auth/oauth2/consent', {
        accept: true,
        oauth_query: back.search.slice(1),
      })
    ).json()) as { url: string };
    back = new URL(decided.url);
  }
  const issued = await app.request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      redirect_uri: CALLBACK,
      client_id: CLIENT,
      code_verifier: verifier,
      resource: mcp,
    }),
  });
  expect(issued.status).toBe(200);
  return ((await issued.json()) as { access_token: string }).access_token;
}

/** The key ID a token was signed with. */
const kidOf = (jwt: string) =>
  (JSON.parse(atob(jwt.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))) as { kid: string })
    .kid;

async function published(): Promise<string[]> {
  const jwks = (await (await app.request(`${BASE}/api/auth/jwks`)).json()) as {
    keys: { kid: string }[];
  };
  return jwks.keys.map((key) => key.kid).sort();
}

function listTools(token: string) {
  return app.request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

test('the signing key is replaced after 90 days, and the old one verifies for 30 more', async () => {
  at(0);
  const first = await accessToken();
  const oldKey = kidOf(first);
  // As a key made before keys were replaced: it has no end of its own, and
  // ends 90 days after it was made all the same.
  await harness.db.update(schema.jwks).set({ expiresAt: null });
  expect(await published()).toEqual([oldKey]);
  expect((await listTools(first)).status).toBe(200);

  // Twenty minutes before the key's 90 days are up: still the same key.
  at(90 * DAY - 20 * MINUTE);
  const before = await accessToken();
  expect(kidOf(before)).toBe(oldKey);

  // Ten minutes after: the token from before still works, by the old key in
  // the JWKS, and the next one is signed by a new key, published beside it.
  at(90 * DAY + 10 * MINUTE);
  expect((await listTools(before)).status).toBe(200);
  const after = await accessToken();
  const newKey = kidOf(after);
  expect(newKey).not.toBe(oldKey);
  expect(await published()).toEqual([newKey, oldKey].sort());
  expect((await listTools(after)).status).toBe(200);
  expect((await listTools(before)).status).toBe(200);

  // Once the 30 days' grace are over, only the new key is published.
  at(121 * DAY);
  expect(await published()).toEqual([newKey]);
  const later = await accessToken();
  expect(kidOf(later)).toBe(newKey);
  expect((await listTools(later)).status).toBe(200);
});

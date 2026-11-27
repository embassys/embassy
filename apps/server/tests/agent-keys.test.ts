/**
 * Each assistant's key pair (D198): made when it signs in, its private half
 * carried in the tokens issued to it and never kept by the server, the same
 * key carried on by a refresh.
 */
import { AGENT_KEY_CLAIM } from '@embassys/auth';
import { AgentKeys, Keyring } from '@embassys/core';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import type { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);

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
  await setUp(owner);
});
afterAll(() => harness.close());

/** An assistant let in by `browser`'s person: its access and refresh tokens. */
async function tokens(browser: Browser) {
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
  const next = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  // An assistant the person let in before comes straight back with a code.
  const back = next.href.startsWith(CALLBACK)
    ? next
    : new URL(
        (
          (await (
            await browser.json('/api/auth/oauth2/consent', {
              accept: true,
              oauth_query: next.search.slice(1),
            })
          ).json()) as { url: string }
        ).url,
      );
  const issued = await token({
    grant_type: 'authorization_code',
    code: back.searchParams.get('code')!,
    redirect_uri: CALLBACK,
    client_id: CLIENT,
    code_verifier: verifier,
    resource: mcp,
  });
  expect(issued.status).toBe(200);
  return (await issued.json()) as { access_token: string; refresh_token: string };
}

function token(body: Record<string, string>) {
  return app.request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
}

function listTools(accessToken: string) {
  return app.request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

const refresh = (refreshToken: string) =>
  token({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLIENT,
    resource: `${BASE}/mcp`,
  });

const claimOf = (accessToken: string) => decodeJwt(accessToken)[AGENT_KEY_CLAIM] as string;
const tailOf = (refreshToken: string) => refreshToken.slice(32);

async function ownerId(): Promise<string> {
  return ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
}

test('a sign-in gives the assistant a key whose private half only its tokens carry', async () => {
  const held = await tokens(owner);
  const sealed = claimOf(held.access_token);
  expect(sealed).toMatch(/^v1\./);
  expect(tailOf(held.refresh_token)).toBe(sealed);

  const userId = idOf('user', await ownerId());
  const kept = await harness.storage.system.agentKeys.list(userId, CLIENT);
  expect(kept).toHaveLength(1);

  // The deploy secret and the database open it only with the token in hand.
  const keyring = await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings });
  const keys = new AgentKeys({ store: harness.storage.system.agentKeys, vault: keyring.vault });
  const opened = await keys.open(sealed, { userId, clientId: CLIENT });
  expect(opened?.publicKey).toBe(kept[0]!.publicKey);

  // Nothing the database holds carries it.
  const dump = JSON.stringify(
    await Promise.all(
      ['oauth_refresh_token', 'oauth_access_token', 'agent_keys', 'verification', 'session'].map(
        async (table) => await harness.db.execute(`select * from ${table}`),
      ),
    ),
  );
  expect(dump).toContain(kept[0]!.publicKey);
  expect(dump).not.toContain(sealed);
  expect(dump).not.toContain(held.refresh_token);
});

test('a refresh carries the same key on; a new sign-in makes a new one', async () => {
  const held = await tokens(owner);
  const sealed = claimOf(held.access_token);
  const userId = idOf('user', await ownerId());
  const before = (await harness.storage.system.agentKeys.list(userId, CLIENT)).length;

  const refreshed = await refresh(held.refresh_token);
  expect(refreshed.status).toBe(200);
  const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
  expect(claimOf(next.access_token)).toBe(sealed);
  expect(tailOf(next.refresh_token)).toBe(sealed);
  expect(next.refresh_token).not.toBe(held.refresh_token);
  expect(await harness.storage.system.agentKeys.list(userId, CLIENT)).toHaveLength(before);
  expect((await listTools(next.access_token)).status).toBe(200);

  const again = await tokens(owner);
  expect(claimOf(again.access_token)).not.toBe(sealed);
  expect(await harness.storage.system.agentKeys.list(userId, CLIENT)).toHaveLength(before + 1);
});

test('a refresh token from before keys gets one at its next refresh', async () => {
  const held = await tokens(owner);
  // A token issued before D198 is Better Auth's 32 letters alone; its stored hash is of those.
  const plain = held.refresh_token.slice(0, 32);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plain)),
  );
  const hashed = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  // Test values only: a base64url hash, and the newest row's own ID.
  await harness.db.execute(
    `update oauth_refresh_token set token = '${hashed}' where id = (select id from oauth_refresh_token order by created_at desc limit 1)`,
  );

  const refreshed = await refresh(plain);
  expect(refreshed.status).toBe(200);
  const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
  expect(claimOf(next.access_token)).toMatch(/^v1\./);
  expect(claimOf(next.access_token)).not.toBe(claimOf(held.access_token));
  expect(tailOf(next.refresh_token)).toBe(claimOf(next.access_token));
});

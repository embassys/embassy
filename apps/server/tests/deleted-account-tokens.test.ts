/**
 * An assistant's tokens die with the account that let it in (risk S7): once
 * a person deletes their account, or an admin deletes it, the access token the
 * assistant holds is refused and its refresh token gets no new one.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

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

/** A new member of the server, signed in. */
async function member(email: string): Promise<Browser> {
  const browser = new Browser(() => app);
  const link = await linkOf(await owner.json('/v1/admin/invites', { email, role: 'member' }));
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Pat',
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  return browser;
}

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
  const consent = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  const decided = (await (
    await browser.json('/api/auth/oauth2/consent', {
      accept: true,
      oauth_query: consent.search.slice(1),
    })
  ).json()) as { url: string };
  const issued = await token({
    grant_type: 'authorization_code',
    code: new URL(decided.url).searchParams.get('code')!,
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

test('deleting one’s own account ends the assistant’s access and refresh tokens', async () => {
  const pat = await member('pat@example.com');
  const held = await tokens(pat);
  expect((await listTools(held.access_token)).status).toBe(200);
  expect((await pat.request('/v1/me', { method: 'DELETE' })).status).toBe(202);
  expect((await listTools(held.access_token)).status).toBe(401);
  expect((await refresh(held.refresh_token)).status).not.toBe(200);
});

test('an admin deleting the account ends them too', async () => {
  const robin = await member('robin@example.com');
  const held = await tokens(robin);
  const id = ((await (await robin.request('/v1/me')).json()) as { id: string }).id;
  expect((await owner.json(`/v1/admin/people/${id}/delete`, {})).status).toBe(200);
  expect((await listTools(held.access_token)).status).toBe(401);
  expect((await refresh(held.refresh_token)).status).not.toBe(200);
});

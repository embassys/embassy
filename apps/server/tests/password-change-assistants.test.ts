/**
 * A changed or reset password ends what the account gave its assistants
 * (D227): the refresh token an assistant holds gets nothing, and its access
 * token from before is refused at `/mcp`. The assistant stays allowed and
 * signs in again; nobody else's assistants are touched.
 */
import { RESEND_ENDPOINT } from '@embassys/mail';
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
const emails: { to: string[]; text: string }[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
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
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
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
  // Codes by email, for resetting a password with one.
  expect(
    (await owner.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <a@example.com>' }))
      .status,
  ).toBe(200);
  expect((await owner.json('/v1/admin/email-codes/on', {})).status).toBe(200);
});
afterAll(() => harness.close());

/** A new member of the server, signed in. */
async function member(email: string, password: string): Promise<Browser> {
  const browser = new Browser(() => app);
  const link = await linkOf(await owner.json('/v1/admin/invites', { email, role: 'member' }));
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Pat',
    password,
  });
  expect((await browser.signIn(email, password)).status).toBe(200);
  return browser;
}

/** The assistant signs in as `browser`'s person: its access and refresh tokens. */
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
  let back = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  // Allowed before, it gets its code without the consent page.
  if (!back.searchParams.has('code')) {
    const decided = (await (
      await browser.json('/api/auth/oauth2/consent', {
        accept: true,
        oauth_query: back.search.slice(1),
      })
    ).json()) as { url: string };
    back = new URL(decided.url);
  }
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

/** A token's `iat` is in whole seconds: the next one starts after the cutoff's. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

/** Another person's assistant, which must keep working throughout. */
let bystander: { browser: Browser; held: { access_token: string; refresh_token: string } };

test('another person’s assistant is signed in', async () => {
  const browser = await member('robin@example.com', 'robin-password-1');
  bystander = { browser, held: await tokens(browser) };
  expect((await listTools(bystander.held.access_token)).status).toBe(200);
});

test('changing the password signs the account’s assistants out, and they sign in again', async () => {
  const pat = await member('pat@example.com', 'pat-password-1');
  const held = await tokens(pat);
  expect((await listTools(held.access_token)).status).toBe(200);
  const changed = await pat.json('/api/auth/change-password', {
    currentPassword: 'pat-password-1',
    newPassword: 'pat-password-2',
    revokeOtherSessions: true,
  });
  expect(changed.status, await changed.clone().text()).toBe(200);
  const refused = await listTools(held.access_token);
  expect(refused.status).toBe(401);
  expect(await refused.text()).toContain('This sign-in has ended.');
  expect((await refresh(held.refresh_token)).status).toBe(400);
  // Still allowed: a new sign-in works, with no consent page, and its tokens too.
  await nextSecond();
  const again = await tokens(pat);
  expect((await listTools(again.access_token)).status).toBe(200);
  expect((await refresh(again.refresh_token)).status).toBe(200);
  // The old refresh token coming back does not end the new sign-in.
  expect((await refresh(held.refresh_token)).status).toBe(400);
  expect((await listTools(again.access_token)).status).toBe(200);
});

test('a wrong current password changes nothing', async () => {
  const sam = await member('sam@example.com', 'sam-password-1');
  const held = await tokens(sam);
  const wrong = await sam.json('/api/auth/change-password', {
    currentPassword: 'not-sams-password',
    newPassword: 'sam-password-2',
    revokeOtherSessions: true,
  });
  expect(wrong.status).toBe(400);
  expect((await listTools(held.access_token)).status).toBe(200);
  expect((await refresh(held.refresh_token)).status).toBe(200);
});

test('resetting the password with an emailed code does the same', async () => {
  const kim = await member('kim@example.com', 'kim-password-1');
  const held = await tokens(kim);
  const asking = new Browser(() => app);
  expect(
    (await asking.json('/api/auth/email-otp/request-password-reset', { email: 'kim@example.com' }))
      .status,
  ).toBe(200);
  const code = emails
    .findLast((e) => e.to.includes('kim@example.com'))!
    .text.match(/^([2-9A-HJKMNP-Z]{8})$/m)![1]!;
  const reset = await asking.json('/api/auth/email-otp/reset-password', {
    email: 'kim@example.com',
    otp: code,
    password: 'kim-password-2',
  });
  expect(reset.status, await reset.clone().text()).toBe(200);
  expect((await listTools(held.access_token)).status).toBe(401);
  expect((await refresh(held.refresh_token)).status).toBe(400);
});

test('resetting it with an admin’s reset link does the same', async () => {
  const lee = await member('lee@example.com', 'lee-password-1');
  const held = await tokens(lee);
  const id = ((await (await lee.request('/v1/me')).json()) as { id: string }).id;
  const link = await linkOf(await owner.json(`/v1/admin/people/${id}/reset-link`, {}));
  const browser = new Browser(() => app);
  const landing = await browser.request(link);
  const resetToken = new URL(landing.headers.get('location')!, BASE).searchParams.get('token')!;
  const reset = await browser.json('/api/auth/reset-password', {
    token: resetToken,
    newPassword: 'lee-password-2',
  });
  expect(reset.status, await reset.clone().text()).toBe(200);
  expect((await listTools(held.access_token)).status).toBe(401);
  expect((await refresh(held.refresh_token)).status).toBe(400);
});

test('nobody else’s assistant was touched', async () => {
  expect((await listTools(bystander.held.access_token)).status).toBe(200);
  expect((await refresh(bystander.held.refresh_token)).status).toBe(200);
});

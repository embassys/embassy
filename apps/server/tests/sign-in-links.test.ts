/**
 * Sign-in links by email (Better Auth's magic link): off until the admin turns
 * them on, sent only to an account that exists, working once, and carrying an
 * assistant's sign-in through to its consent page.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const emails: { to: string[]; subject: string; text: string }[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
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

const owner = new Browser(() => app);

/** Asks for a link from a browser that is not signed in, as one address on the network. */
function ask(email: string, ip: string, extra: object = {}, browser = new Browser(() => app)) {
  return browser.request('/api/auth/sign-in/magic-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-ip': ip },
    body: JSON.stringify({ email, callbackURL: '/app/home', ...extra }),
  });
}

/** The link in the last email to `to`. */
function linkTo(to: string): string {
  const email = emails.findLast((e) => e.to.includes(to));
  const link = email?.text.split('\n').find((line) => line.startsWith(`${BASE}/`));
  if (!link) throw new Error(`no link emailed to ${to}`);
  return link;
}

async function info() {
  return (await (await owner.request('/app/api/sign-in')).json()) as { sign_in_links: boolean };
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: outbound,
      clientIp: (request) => request.headers.get('x-client-ip'),
    },
  }));
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  const member = new Browser(() => app);
  const accepted = await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect(accepted.status).toBeLessThan(300);
});
afterAll(() => harness.close());

describe('sign-in links', () => {
  test('are off until the admin turns them on, which needs email', async () => {
    expect(await info()).toMatchObject({ sign_in_links: false });
    expect((await ask('max@example.com', '10.0.0.1')).status).toBe(404);
    const refused = await owner.json('/v1/admin/sign-in-links/on', {});
    expect(refused.status).toBe(400);

    const mail = await owner.json('/v1/admin/mail', {
      apiKey: 're_test',
      from: 'Embassy <auth@example.com>',
    });
    expect(mail.status).toBe(200);
    const on = await owner.json('/v1/admin/sign-in-links/on', {});
    expect(on.status, await on.clone().text()).toBe(200);
    expect(await info()).toMatchObject({ sign_in_links: true });
    expect(await (await owner.request('/v1/admin')).json()).toMatchObject({ signInLinks: true });
  });

  test('are emailed to an account only, and the answer is the same for anyone', async () => {
    const before = emails.length;
    const stored = (await harness.db.select().from(schema.verification)).length;
    const stranger = await ask('nobody@example.com', '10.0.0.2');
    expect(stranger.status).toBe(200);
    expect(emails).toHaveLength(before);
    // Nothing is stored for an address nobody has (D133).
    expect(await harness.db.select().from(schema.verification)).toHaveLength(stored);

    const max = await ask('Max@Example.com', '10.0.0.2');
    expect(max.status).toBe(200);
    expect(await max.json()).toEqual(await stranger.json());
    expect(emails).toHaveLength(before + 1);
    expect(emails.at(-1)).toMatchObject({
      to: ['max@example.com'],
      subject: `Sign in to ${new URL(BASE).host}`,
    });
  });

  test('sign in once, and the database holds no link that works', async () => {
    const link = linkTo('max@example.com');
    const token = new URL(link).searchParams.get('token')!;
    const rows = await harness.db.select().from(schema.verification);
    expect(JSON.stringify(rows)).not.toContain(token);

    const phone = new Browser(() => app);
    const opened = await phone.request(link.slice(BASE.length));
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe(`${BASE}/app/home`);
    const me = (await (await phone.request('/v1/me')).json()) as { email: string };
    expect(me.email).toBe('max@example.com');

    const again = await new Browser(() => app).request(link.slice(BASE.length));
    expect(again.status).toBe(302);
    expect(again.headers.get('location')).toContain('error=INVALID_TOKEN');
  });

  test('reach one address only three times in 15 minutes, whoever asks', async () => {
    const before = emails.length;
    for (const ip of ['10.0.1.1', '10.0.1.2', '10.0.1.3'])
      expect((await ask('max@example.com', ip)).status).toBe(200);
    // Max had one already: two more are sent, the third is not.
    expect(emails.length - before).toBe(2);
    // An address nobody has gets the same answer every time; limits per network are the proxy's (D134).
    for (let i = 0; i < 6; i++)
      expect((await ask('nobody@example.com', '10.0.2.1')).status).toBe(200);
  });

  test("carry an assistant's sign-in on to its consent page", async () => {
    const browser = new Browser(() => app);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(randomToken(48)),
      code_challenge_method: 'S256',
      resource: `${BASE}/mcp`,
    });
    const login = new URL(
      (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
      BASE,
    );
    expect(login.pathname).toBe('/app/login');
    const back = `${login.pathname}${login.search}`;
    expect((await ask(ADMIN.email, '10.0.3.1', { callbackURL: back }, browser)).status).toBe(200);

    const opened = await browser.request(linkTo(ADMIN.email).slice(BASE.length));
    expect(opened.headers.get('location')).toBe(`${BASE}${back}`);
    const resumed = await browser.json('/api/auth/oauth2/continue', {
      selected: true,
      oauth_query: login.search.slice(1),
    });
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    const next = (await resumed.json()) as { url?: string; redirect_uri?: string };
    expect(new URL((next.url ?? next.redirect_uri)!, BASE).pathname).toBe('/app/consent');
  });

  test('turned off, the sign-in page stops offering them', async () => {
    const off = await owner.json('/v1/admin/sign-in-links/off', {});
    expect(off.status).toBe(200);
    expect(await info()).toMatchObject({ sign_in_links: false });
    expect((await ask('max@example.com', '10.0.4.1')).status).toBe(404);
  });
});

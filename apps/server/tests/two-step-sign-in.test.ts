/**
 * Two-step sign-in and passkeys (D192): an authenticator app's code after a
 * password, a code by email and a sign-in link; backup codes that each work
 * once; never a code by email as the second step; changes to how an account
 * signs in only soon after signing in; and passkeys bound to the server's
 * address.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';
import { totp } from './totp.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const emails: { to: string[]; text: string }[] = [];
const MAX = { email: 'max@example.com', password: 'member-password-1' };
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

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

function post(browser: Browser, path: string, body: object) {
  return browser.json(`/api/auth${path}`, body);
}

async function signedInAs(browser: Browser): Promise<string | null> {
  const me = await browser.request('/v1/me');
  return me.status === 200 ? ((await me.json()) as { email: string }).email : null;
}

/** A browser signed in with Max's password: the second step still to come. */
async function startSignIn() {
  const browser = new Browser(() => app);
  const response = await browser.signIn(MAX.email, MAX.password);
  return { browser, response };
}

/** Makes every session older than a recent sign-in. */
async function ageSessions() {
  await harness.db.update(schema.session).set({ createdAt: new Date(Date.now() - 60 * 60 * 1000) });
}

/** Whether Max's account has two-step sign-in on. */
async function maxSteps(): Promise<boolean | null> {
  const rows = await harness.db.select().from(schema.user);
  return rows.find((row) => row.email === MAX.email)?.twoFactorEnabled ?? null;
}

let uri = '';
let backupCodes: string[] = [];

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: MAX.email, role: 'member' }),
  );
  const accepted = await new Browser(() => app).json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: MAX.password,
  });
  expect(accepted.status).toBe(200);
  // Email, for codes and sign-in links.
  expect(
    (await owner.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <a@example.com>' }))
      .status,
  ).toBe(200);
  expect((await owner.json('/v1/admin/email-codes/on', {})).status).toBe(200);
  expect((await owner.json('/v1/admin/sign-in-links/on', {})).status).toBe(200);
});
afterAll(() => harness.close());

describe('two-step sign-in', () => {
  test('is offered where a password or email signs in', async () => {
    const setup = (await (await owner.request('/app/api/setup')).json()) as Record<string, unknown>;
    expect(setup).toMatchObject({ second_step: true, passkeys: true });
    const signIn = (await (await new Browser(() => app).request('/app/api/sign-in')).json()) as {
      passkeys: boolean;
    };
    expect(signIn.passkeys).toBe(true);
  });

  test('turns on with the authenticator app’s code, and asks for the password there is', async () => {
    const { browser } = await startSignIn();
    const noPassword = await post(browser, '/two-factor/enable', {});
    expect(noPassword.status).toBe(400);
    // Email is never the second step.
    const byEmail = await post(browser, '/two-factor/enable', {
      password: MAX.password,
      method: 'otp',
    });
    expect(byEmail.status).toBe(404);
    const enabled = await post(browser, '/two-factor/enable', { password: MAX.password });
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const body = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
    uri = body.totpURI;
    backupCodes = body.backupCodes;
    expect(new URL(uri).protocol).toBe('otpauth:');
    // The app lists the code under the server's address.
    expect(decodeURIComponent(uri)).toContain(new URL(BASE).host);
    expect(backupCodes).toHaveLength(10);
    // Not on until a code from the app shows it was set up.
    expect(await maxSteps()).toBe(false);
    const wrong = await post(browser, '/two-factor/verify-totp', { code: '000000' });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    const verified = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(verified.status, await verified.clone().text()).toBe(200);
    expect(await maxSteps()).toBe(true);
    // The secret and codes are kept sealed.
    const stored = JSON.stringify(await harness.db.select().from(schema.twoFactor));
    expect(stored).not.toContain(new URL(uri).searchParams.get('secret'));
    expect(stored).not.toContain(backupCodes[0]);
  });

  test('a password signs in only with the app’s code after it', async () => {
    const { browser, response } = await startSignIn();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
    expect(await signedInAs(browser)).toBeNull();
    const wrong = await post(browser, '/two-factor/verify-totp', { code: '000000' });
    expect(wrong.status).toBe(401);
    expect(await signedInAs(browser)).toBeNull();
    // Another browser has no step to finish.
    const stranger = await post(new Browser(() => app), '/two-factor/verify-totp', {
      code: await totp(uri),
    });
    expect(stranger.status).toBeGreaterThanOrEqual(400);
    const right = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(right.status, await right.clone().text()).toBe(200);
    expect(await signedInAs(browser)).toBe(MAX.email);
  });

  test('a backup code stands in for the app once', async () => {
    const first = await startSignIn();
    const used = await post(first.browser, '/two-factor/verify-backup-code', {
      code: backupCodes[0],
    });
    expect(used.status, await used.clone().text()).toBe(200);
    expect(await signedInAs(first.browser)).toBe(MAX.email);
    const again = await startSignIn();
    const reused = await post(again.browser, '/two-factor/verify-backup-code', {
      code: backupCodes[0],
    });
    expect(reused.status).toBeGreaterThanOrEqual(400);
    expect(await signedInAs(again.browser)).toBeNull();
  });

  test('a code by email asks for the second step too, and is never one', async () => {
    const browser = new Browser(() => app);
    const sent = await post(browser, '/email-otp/send-verification-otp', {
      email: MAX.email,
      type: 'sign-in',
    });
    expect(sent.status).toBe(200);
    const code = emails
      .findLast((e) => e.to.includes(MAX.email))!
      .text.match(/^([2-9A-HJKMNP-Z]{8})$/m)![1];
    const signedIn = await post(browser, '/sign-in/email-otp', { email: MAX.email, otp: code });
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    expect(await signedIn.json()).toMatchObject({ twoFactorRedirect: true });
    expect(await signedInAs(browser)).toBeNull();
    for (const path of ['/two-factor/send-otp', '/two-factor/verify-otp'])
      expect((await post(browser, path, { code: '123456' })).status).toBe(404);
    const right = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(right.status).toBe(200);
    expect(await signedInAs(browser)).toBe(MAX.email);
  });

  test('a sign-in link opens the sign-in page’s second step', async () => {
    const browser = new Browser(() => app);
    const asked = await browser.json('/api/auth/sign-in/magic-link', {
      email: MAX.email,
      callbackURL: '/app/home',
    });
    expect(asked.status).toBe(200);
    const link = emails
      .findLast((e) => e.to.includes(MAX.email))!
      .text.split('\n')
      .find((line) => line.startsWith(`${BASE}/`))!;
    const opened = await browser.request(link.slice(BASE.length));
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe('/app/login?second_step=1&next=%2Fapp%2Fhome');
    expect(await signedInAs(browser)).toBeNull();
    const right = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(right.status).toBe(200);
    expect(await signedInAs(browser)).toBe(MAX.email);
  });

  test('an assistant’s sign-in goes on to its consent page only after the second step', async () => {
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
    const oauth_query = login.search.slice(1);
    const first = await post(browser, '/sign-in/email', { ...MAX, oauth_query });
    expect(first.status).toBe(200);
    const asked = (await first.json()) as Record<string, unknown>;
    expect(asked).toMatchObject({ twoFactorRedirect: true });
    expect(asked).not.toHaveProperty('url');
    expect(await signedInAs(browser)).toBeNull();
    const second = await post(browser, '/two-factor/verify-totp', {
      code: await totp(uri),
      oauth_query,
    });
    expect(second.status, await second.clone().text()).toBe(200);
    const next = (await second.json()) as { url?: string; redirect_uri?: string };
    expect(new URL((next.url ?? next.redirect_uri)!, BASE).pathname).toBe('/app/consent');
  });

  test('turning it off or new backup codes need a recent sign-in', async () => {
    const { browser } = await startSignIn();
    expect(
      (await post(browser, '/two-factor/verify-totp', { code: await totp(uri, 1) })).status,
    ).toBe(200);
    await ageSessions();
    for (const path of ['/two-factor/disable', '/two-factor/generate-backup-codes']) {
      const stale = await post(browser, path, { password: MAX.password });
      expect(stale.status).toBe(403);
      expect(await stale.json()).toMatchObject({ code: 'SESSION_NOT_FRESH' });
    }
    // The app's secret is never shown again.
    expect(
      (await post(browser, '/two-factor/get-totp-uri', { password: MAX.password })).status,
    ).toBe(404);
    // Signing in again, with both steps, makes the change.
    const fresh = await startSignIn();
    expect(
      (await post(fresh.browser, '/two-factor/verify-backup-code', { code: backupCodes[1] }))
        .status,
    ).toBe(200);
    const renewed = await post(fresh.browser, '/two-factor/generate-backup-codes', {
      password: MAX.password,
    });
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    const off = await post(fresh.browser, '/two-factor/disable', { password: MAX.password });
    expect(off.status, await off.clone().text()).toBe(200);
    const plain = await startSignIn();
    expect(await plain.response.json()).not.toHaveProperty('twoFactorRedirect');
    expect(await signedInAs(plain.browser)).toBe(MAX.email);
  });
});

describe('an admin', () => {
  test('turns two-step sign-in off for someone locked out, and signs them out', async () => {
    const { browser } = await startSignIn();
    const enabled = await post(browser, '/two-factor/enable', { password: MAX.password });
    const again = ((await enabled.json()) as { totpURI: string }).totpURI;
    expect(
      (await post(browser, '/two-factor/verify-totp', { code: await totp(again) })).status,
    ).toBe(200);
    expect(await maxSteps()).toBe(true);
    const admin = (await (await owner.request('/v1/admin')).json()) as {
      people: { id: string; email: string; twoStep?: boolean }[];
    };
    const max = admin.people.find((person) => person.email === MAX.email)!;
    expect(max.twoStep).toBe(true);
    const off = await owner.json(`/v1/admin/people/${max.id}/two-step-off`, {});
    expect(off.status, await off.clone().text()).toBe(200);
    expect(await maxSteps()).toBe(false);
    expect(await signedInAs(browser)).toBeNull();
    expect((await owner.json(`/v1/admin/people/${max.id}/two-step-off`, {})).status).toBe(409);
    const plain = await startSignIn();
    expect(await signedInAs(plain.browser)).toBe(MAX.email);
  });
});

describe('passkeys', () => {
  test('are bound to the server’s address', async () => {
    const options = await new Browser(() => app).request(
      '/api/auth/passkey/generate-authenticate-options',
    );
    expect(options.status).toBe(200);
    expect(await options.json()).toMatchObject({ rpId: new URL(BASE).hostname });
  });

  test('are added and removed only soon after signing in', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const fresh = await browser.request('/api/auth/passkey/generate-register-options');
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    expect(await fresh.json()).toMatchObject({ rp: { id: new URL(BASE).hostname } });
    await ageSessions();
    const stale = await browser.request('/api/auth/passkey/generate-register-options');
    expect(stale.status).toBe(403);
    const removal = await post(browser, '/passkey/delete-passkey', { id: 'none' });
    expect(removal.status).toBe(403);
    // Listing them needs only a session.
    const list = await browser.request('/api/auth/passkey/list-user-passkeys');
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
  });
});

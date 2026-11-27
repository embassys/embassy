/**
 * Google CASA AL1, session management (test cases 2.1.1 to 2.4.1), as the
 * product passed them on 2026-11-15: no secrets in URLs, sign-out and expiry
 * ending sessions on the server, a changed or reset password ending the other
 * sessions and the assistants' tokens (D227), access tokens of one hour,
 * Secure and HttpOnly cookies, a new session per sign-in, tampered tokens
 * refused, and a full sign-in or a recent one before sensitive changes. See
 * docs/casa.md. Each failure names the test case it breaks.
 */
import { createAuth } from '@embassys/auth';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring } from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { createEmbassy } from '../../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, phoneSession, SECRET, setUp } from '../helpers.ts';
import { totp } from '../totp.ts';

const MCP = `${BASE}/mcp`;
const ISSUER = `${BASE}/api/auth`;
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const HTTPS = 'https://embassy.example.com';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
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

const owner = new Browser(() => app);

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
afterAll(async () => {
  vi.useRealTimers();
  await harness.close();
});

/** A new member of the server, with a password, signed in. */
async function member(email: string, password: string): Promise<Browser> {
  const link = await linkOf(await owner.json('/v1/admin/invites', { email, role: 'member' }));
  const accepted = await new Browser(() => app).json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Pat',
    password,
  });
  expect(accepted.status).toBe(200);
  return signedIn(email, password);
}

async function signedIn(email: string, password: string): Promise<Browser> {
  const browser = new Browser(() => app);
  expect((await browser.signIn(email, password)).status).toBe(200);
  return browser;
}

/** Who `browser` is signed in as, or null. */
async function me(browser: Browser): Promise<string | null> {
  const response = await browser.request('/v1/me');
  return response.status === 200 ? ((await response.json()) as { email: string }).email : null;
}

/** `/v1/me` with exactly these cookies, as a browser replaying them would send. */
function withCookies(cookies: [string, string][]) {
  return app.request(`${BASE}/v1/me`, {
    headers: { cookie: cookies.map(([k, v]) => `${k}=${v}`).join('; ') },
  });
}

/** `/v1/me` with a phone's session header. */
function asPhone(token: string, path = '/v1/me') {
  return app.request(`${BASE}${path}`, { headers: { 'x-envoy-mobile-session': token } });
}

function sessionCookie(browser: Browser): string {
  const found = browser.cookieList().find(([name]) => name.endsWith('session_token'));
  if (!found) throw new Error('no session cookie');
  return found[1];
}

/** An assistant signs in as `browser`'s person: its whole token response. */
async function assistant(browser: Browser) {
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: MCP,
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
  const issued = await tokenEndpoint({
    grant_type: 'authorization_code',
    code: back.searchParams.get('code')!,
    redirect_uri: CALLBACK,
    client_id: CLIENT,
    code_verifier: verifier,
    resource: MCP,
  });
  expect(issued.status).toBe(200);
  return (await issued.json()) as {
    access_token: string;
    refresh_token: string;
    id_token: string;
    expires_in: number;
  };
}

function tokenEndpoint(body: Record<string, string>) {
  return app.request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
}

const refresh = (refreshToken: string) =>
  tokenEndpoint({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLIENT,
    resource: MCP,
  });

function listTools(accessToken: string) {
  return app.request(MCP, {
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

const fromB64 = (part: string) =>
  JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
const toB64 = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The last emailed code to `to`. */
function codeTo(to: string): string {
  const code = emails
    .findLast((e) => e.to.includes(to))
    ?.text.match(/^([2-9A-HJKMNP-Z]{8})$/m)?.[1];
  if (!code) throw new Error(`no code emailed to ${to}`);
  return code;
}

/** Runs `body` with the date faked, starting now; the real clock is back after. */
async function withClock(body: (at: (ms: number) => void) => Promise<void>): Promise<void> {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  try {
    await body((ms) => vi.setSystemTime(start + ms));
  } finally {
    vi.useRealTimers();
    // The jobs a request runs at the faked date swept every session it had ended.
    expect((await owner.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  }
}

describe('CASA 2.1.1 no passwords or session tokens in URLs', () => {
  test('a password in the query string signs nobody in', async () => {
    await member('quinn@example.com', 'quinn-password-1');
    const query = new URLSearchParams({ email: 'quinn@example.com', password: 'quinn-password-1' });
    for (const method of ['GET', 'POST']) {
      const browser = new Browser(() => app);
      const response = await browser.request(`/api/auth/sign-in/email?${query}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect(response.status, `CASA 2.1.1: ${method} with the password in the URL`).not.toBe(200);
      expect(await me(browser), 'CASA 2.1.1: signed in by a password in a URL').toBeNull();
    }
  });

  test('signing in sets the session in a cookie, and redirects nowhere with it', async () => {
    const browser = new Browser(() => app);
    const response = await browser.signIn('quinn@example.com', 'quinn-password-1');
    expect(response.status).toBe(200);
    expect(response.headers.get('location'), 'CASA 2.1.1: sign-in answers with a URL').toBeNull();
    const cookies = response.headers.getSetCookie().join('\n');
    expect(cookies, 'CASA 2.1.1: the session is a cookie').toMatch(/session_token=/);
    const token = sessionCookie(browser).split('.')[0]!;
    expect(token.length).toBeGreaterThan(0);
    const logout = await browser.json('/auth/logout', {});
    expect(logout.status).toBe(200);
    const { logout_url } = (await logout.json()) as { logout_url: string };
    expect(logout_url, 'CASA 2.1.1: the sign-out URL carries the session').not.toContain(token);
    expect(logout.headers.get('location')).toBeNull();
  });

  test('a phone session is read from its header, never from the query string', async () => {
    const token = await phoneSession(() => app, 'quinn@example.com', 'quinn-password-1');
    expect((await asPhone(token)).status).toBe(200);
    const query = new URLSearchParams({
      'x-envoy-mobile-session': token,
      session_token: token,
      token,
    });
    const inUrl = await app.request(`${BASE}/v1/me?${query}`);
    expect(inUrl.status, 'CASA 2.1.1: a session token in the URL was accepted').toBe(401);
  });
});

describe('CASA 2.2.1 logout and expiry invalidate sessions', () => {
  test('signing out deletes the session on the server: its old cookie gets 401', async () => {
    const browser = await member('rae@example.com', 'rae-password-1');
    const kept = browser.cookieList();
    expect((await withCookies(kept)).status).toBe(200);
    expect((await browser.json('/auth/logout', {})).status).toBe(200);
    expect((await withCookies(kept)).status, 'CASA 2.2.1: the session outlived sign-out').toBe(401);
  });

  test('a phone signing out ends its session on the server', async () => {
    const token = await phoneSession(() => app, 'rae@example.com', 'rae-password-1');
    expect((await asPhone(token)).status).toBe(200);
    const out = await app.request(`${BASE}/auth/mobile/logout`, {
      method: 'POST',
      headers: { 'x-envoy-mobile-session': token },
    });
    expect(out.status).toBe(200);
    expect((await asPhone(token)).status, 'CASA 2.2.1: the phone session outlived sign-out').toBe(
      401,
    );
  });

  test('a browser session ends 7 days after it was made', async () => {
    await withClock(async (at) => {
      const browser = await signedIn('rae@example.com', 'rae-password-1');
      const kept = browser.cookieList();
      // Used within its first day, so it is not renewed (Better Auth renews a day-old session).
      at(60 * MINUTE);
      expect((await withCookies(kept)).status, 'CASA 2.2.1: ended before 7 days').toBe(200);
      at(7 * DAY + MINUTE);
      expect((await withCookies(kept)).status, 'CASA 2.2.1: alive after 7 days').toBe(401);
    });
  });

  test('a phone session ends 30 days after its last use', async () => {
    await withClock(async (at) => {
      const token = await phoneSession(() => app, 'rae@example.com', 'rae-password-1');
      at(30 * DAY + MINUTE);
      expect((await asPhone(token)).status, 'CASA 2.2.1: phone alive after 30 days').toBe(401);
    });
  });
});

describe('CASA 2.2.2 other sessions end on a password change or reset', () => {
  test('changing the password ends every other session, a phone’s too', async () => {
    const here = await member('sky@example.com', 'sky-password-1');
    const elsewhere = await signedIn('sky@example.com', 'sky-password-1');
    const phone = await phoneSession(() => app, 'sky@example.com', 'sky-password-1');
    const changed = await here.json('/api/auth/change-password', {
      currentPassword: 'sky-password-1',
      newPassword: 'sky-password-2',
      revokeOtherSessions: true,
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(await me(elsewhere), 'CASA 2.2.2: another browser stayed signed in').toBeNull();
    expect((await asPhone(phone)).status, 'CASA 2.2.2: a phone stayed signed in').toBe(401);
    expect(await me(here)).toBe('sky@example.com');
  });

  test('resetting the password ends every session', async () => {
    const one = await signedIn('sky@example.com', 'sky-password-2');
    const two = await signedIn('sky@example.com', 'sky-password-2');
    const asking = new Browser(() => app);
    expect(
      (
        await asking.json('/api/auth/email-otp/request-password-reset', {
          email: 'sky@example.com',
        })
      ).status,
    ).toBe(200);
    const reset = await asking.json('/api/auth/email-otp/reset-password', {
      email: 'sky@example.com',
      otp: codeTo('sky@example.com'),
      password: 'sky-password-3',
    });
    expect(reset.status, await reset.clone().text()).toBe(200);
    expect(await me(one), 'CASA 2.2.2: a session outlived the reset').toBeNull();
    expect(await me(two), 'CASA 2.2.2: a session outlived the reset').toBeNull();
  });

  test('changing the password cuts off the assistants’ tokens (D227)', async () => {
    const browser = await signedIn('sky@example.com', 'sky-password-3');
    const held = await assistant(browser);
    expect((await listTools(held.access_token)).status).toBe(200);
    const changed = await browser.json('/api/auth/change-password', {
      currentPassword: 'sky-password-3',
      newPassword: 'sky-password-4',
      revokeOtherSessions: true,
    });
    expect(changed.status).toBe(200);
    expect(
      (await listTools(held.access_token)).status,
      'CASA 2.2.2: an access token outlived the password change',
    ).toBe(401);
    expect(
      (await refresh(held.refresh_token)).status,
      'CASA 2.2.2: a refresh token outlived the password change',
    ).toBe(400);
  });
});

describe('CASA 2.2.3 stateless tokens expire within 24 hours', () => {
  test('an assistant’s access token lasts exactly one hour (exp - iat = 3600)', async () => {
    const held = await assistant(await signedIn(ADMIN.email, ADMIN.password));
    const claims = fromB64(held.access_token.split('.')[1]!) as { exp: number; iat: number };
    expect(claims.exp - claims.iat, 'CASA 2.2.3: access token lifetime').toBe(3600);
    expect(held.expires_in, 'CASA 2.2.3: expires_in').toBe(3600);
  });
});

describe('CASA 2.3.3 a new random session token per sign-in', () => {
  test('signing in twice gives two different, long session tokens', async () => {
    const first = sessionCookie(await signedIn(ADMIN.email, ADMIN.password)).split('.')[0]!;
    const second = sessionCookie(await signedIn(ADMIN.email, ADMIN.password)).split('.')[0]!;
    expect(first, 'CASA 2.3.3: the same session token twice').not.toBe(second);
    expect(first.length, 'CASA 2.3.3: session token length').toBeGreaterThanOrEqual(32);
  });
});

describe('CASA 2.3.4 tampered JWTs are refused', () => {
  let held: Awaited<ReturnType<typeof assistant>>;
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;

  beforeAll(async () => {
    held = await assistant(await signedIn(ADMIN.email, ADMIN.password));
    const [h, p] = held.access_token.split('.');
    header = fromB64(h!);
    claims = fromB64(p!);
    expect((await listTools(held.access_token)).status).toBe(200);
  });

  test('an unsigned token (alg: none) gets 401', async () => {
    const unsigned = `${toB64({ ...header, alg: 'none' })}.${toB64(claims)}.`;
    expect((await listTools(unsigned)).status, 'CASA 2.3.4: alg none accepted').toBe(401);
  });

  test('a token with a changed signature gets 401', async () => {
    const [h, p, sig] = held.access_token.split('.');
    const flipped = `${sig!.slice(0, -4)}${sig!.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
    expect((await listTools(`${h}.${p}.${flipped}`)).status, 'CASA 2.3.4: bad signature').toBe(401);
  });

  test('a token whose claims were changed under the old signature gets 401', async () => {
    const [h, , sig] = held.access_token.split('.');
    const longer = toB64({ ...claims, exp: (claims.exp as number) + 86_400 });
    expect((await listTools(`${h}.${longer}.${sig}`)).status, 'CASA 2.3.4: edited claims').toBe(
      401,
    );
  });

  test('a token the server signed for another audience (the ID token) gets 401', async () => {
    const idClaims = fromB64(held.id_token.split('.')[1]!);
    expect(idClaims.aud).not.toEqual(expect.arrayContaining([MCP]));
    expect((await listTools(held.id_token)).status, 'CASA 2.3.4: wrong audience').toBe(401);
  });

  test('a token the server signed for another audience (a session JWT) gets 401', async () => {
    const response = await (await signedIn(ADMIN.email, ADMIN.password)).request('/api/auth/token');
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    expect([fromB64(token.split('.')[1]!).aud].flat()).not.toContain(MCP);
    expect((await listTools(token)).status, 'CASA 2.3.4: wrong audience').toBe(401);
  });

  test('a token signed with the same key, checked for another issuer, is refused', async () => {
    // Better Auth signs only for its own issuer, so a validly signed token
    // naming another one cannot be had. This checks the other way round: the
    // same key set, behind a verifier for another server's address.
    const { authSecret } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    const elsewhere = 'https://elsewhere.example.com';
    const auth = createAuth({
      publicUrl: elsewhere,
      secret: authSecret,
      storage: harness.storage,
      fetchClientMetadata: outbound,
    });
    const verifier = auth.mcpVerifier(elsewhere);
    expect(verifier.issuer).not.toBe(ISSUER);
    const answer = await verifier.protect(async () => new Response('let in'))(
      new Request(`${elsewhere}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${held.access_token}` },
      }),
    );
    expect(answer.status, 'CASA 2.3.4: wrong issuer').toBe(401);
    // The same token and keys at its own issuer are let in.
    const home = createAuth({
      publicUrl: BASE,
      secret: authSecret,
      storage: harness.storage,
      fetchClientMetadata: outbound,
    }).mcpVerifier(BASE);
    const own = await home.protect(async () => new Response('let in'))(
      new Request(MCP, {
        method: 'POST',
        headers: { authorization: `Bearer ${held.access_token}` },
      }),
    );
    expect(own.status).toBe(200);
  });
});

describe('CASA 2.4.1 a full or recent sign-in before sensitive changes', () => {
  const MAX = { email: 'max@example.com', password: 'max-password-1' };
  let uri = '';
  let backupCodes: string[] = [];

  /** Signs Max in with both steps. */
  async function bothSteps(): Promise<Browser> {
    const browser = new Browser(() => app);
    expect((await browser.signIn(MAX.email, MAX.password)).status).toBe(200);
    const second = await browser.json('/api/auth/two-factor/verify-backup-code', {
      code: backupCodes.shift(),
    });
    expect(second.status, await second.clone().text()).toBe(200);
    return browser;
  }

  beforeAll(async () => {
    const browser = await member(MAX.email, MAX.password);
    const enabled = await browser.json('/api/auth/two-factor/enable', { password: MAX.password });
    expect(enabled.status).toBe(200);
    ({ totpURI: uri, backupCodes } = (await enabled.json()) as {
      totpURI: string;
      backupCodes: string[];
    });
    expect(
      (await browser.json('/api/auth/two-factor/verify-totp', { code: await totp(uri) })).status,
    ).toBe(200);
  });

  test('a password alone makes no session while the second step is to come', async () => {
    const browser = new Browser(() => app);
    const first = await browser.signIn(MAX.email, MAX.password);
    expect(await first.json()).toMatchObject({ twoFactorRedirect: true });
    expect(first.headers.getSetCookie().join('\n')).not.toMatch(/session_token=[^;]/);
    expect(await me(browser), 'CASA 2.4.1: a session before the second step').toBeNull();
    const second = await browser.json('/api/auth/two-factor/verify-totp', {
      code: await totp(uri, 1),
    });
    expect(second.status).toBe(200);
    expect(await me(browser)).toBe(MAX.email);
  });

  test('two-step sign-in changes and backup codes work within 15 minutes of signing in, not after', async () => {
    await withClock(async (at) => {
      const browser = await bothSteps();
      at(15 * MINUTE - 30 * 1000);
      const recent = await browser.json('/api/auth/two-factor/generate-backup-codes', {
        password: MAX.password,
      });
      expect(recent.status, 'CASA 2.4.1: refused within 15 minutes').toBe(200);
      backupCodes = ((await recent.json()) as { backupCodes: string[] }).backupCodes;
      at(15 * MINUTE + 30 * 1000);
      for (const path of [
        '/two-factor/disable',
        '/two-factor/enable',
        '/two-factor/generate-backup-codes',
      ]) {
        const stale = await browser.json(`/api/auth${path}`, { password: MAX.password });
        expect(stale.status, `CASA 2.4.1: ${path} after 15 minutes`).toBe(403);
        expect(await stale.json()).toMatchObject({ code: 'SESSION_NOT_FRESH' });
      }
    });
  });

  test('removing a passkey needs a sign-in within 15 minutes', async () => {
    await withClock(async (at) => {
      const browser = await signedIn(ADMIN.email, ADMIN.password);
      at(15 * MINUTE + 30 * 1000);
      const stale = await browser.json('/api/auth/passkey/delete-passkey', { id: 'none' });
      expect(stale.status, 'CASA 2.4.1: passkey removed with a stale sign-in').toBe(403);
    });
  });

  test('the account’s email address cannot be changed', async () => {
    const browser = await signedIn(ADMIN.email, ADMIN.password);
    for (const [path, body] of [
      ['/change-email', { newEmail: 'someone-else@example.com' }],
      ['/email-otp/change-email', { newEmail: 'someone-else@example.com', otp: '2345ABCD' }],
      ['/email-otp/request-email-change', { newEmail: 'someone-else@example.com' }],
    ] as const) {
      const response = await browser.json(`/api/auth${path}`, body);
      expect(response.status, `CASA 2.4.1: ${path}`).toBeGreaterThanOrEqual(400);
    }
    expect(await me(browser), 'CASA 2.4.1: the address changed').toBe(ADMIN.email);
  });

  test('an account awaiting approval gets no session', async () => {
    await member('wren@example.com', 'wren-password-1');
    const wren = (await harness.storage.accounts.byEmail('wren@example.com'))!.id;
    await harness.storage.accounts.setApproval(wren, 'pending');
    try {
      const browser = new Browser(() => app);
      const refused = await browser.signIn('wren@example.com', 'wren-password-1');
      expect(refused.status, 'CASA 2.4.1: a pending account signed in').toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'account_pending_approval' });
      expect(await me(browser), 'CASA 2.4.1: a pending account has a session').toBeNull();
    } finally {
      await harness.storage.accounts.setApproval(wren, null);
    }
  });
});

/**
 * 2.3.1 and 2.3.2 on a server whose public address is https, as production's
 * is: every cookie it sets, Better Auth's and its own.
 */
describe('cookies on an https server', () => {
  let secure: { harness: Awaited<ReturnType<typeof testStorage>>; app: Hono };
  /** Every Set-Cookie line the https server sent, by the step that sent it. */
  const seen: { step: string; line: string }[] = [];

  async function record(step: string, response: Promise<Response>): Promise<Response> {
    const answered = await response;
    for (const line of answered.headers.getSetCookie()) seen.push({ step, line });
    return answered;
  }

  beforeAll(async () => {
    const storage = await testStorage();
    const embassy = await createEmbassy({
      secret: SECRET,
      storage: storage.storage,
      platform: { fetch: outbound, fetchClientMetadata: outbound },
    });
    secure = { harness: storage, app: embassy.app };
    const browser = new Browser(() => secure.app, HTTPS);
    const setup = await browser.json('/setup', { secret: SECRET, publicUrl: HTTPS, ...ADMIN });
    expect(setup.status, await setup.clone().text()).toBe(200);
    // An assistant's sign-in begun signed out: its signed request, for the resume cookie.
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(randomToken(48)),
      code_challenge_method: 'S256',
      resource: `${HTTPS}/mcp`,
    });
    const login = new URL(
      (
        await record('authorize', browser.request(`/api/auth/oauth2/authorize?${params}`))
      ).headers.get('location')!,
      HTTPS,
    );
    expect((await record('sign-in', browser.signIn(ADMIN.email, ADMIN.password))).status).toBe(200);
    const google = await browser.json('/v1/admin/connectors/google', {
      clientId: 'test.apps.googleusercontent.com',
      clientSecret: 'google-secret',
    });
    expect(google.status).toBe(200);
    // The setup guide's own check of a connection: the return cookie.
    await record('connect', browser.json('/v1/connections/google/start', { return: 'setup' }));
    // A phone's sign-in in the browser it opens: the pending sign-in cookie.
    const started = (await (
      await secure.app.request(`${HTTPS}/auth/mobile/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challenge: await codeChallenge(randomToken(48)),
          state: randomToken(),
        }),
      })
    ).json()) as { authorization_url: string };
    await record('phone sign-in', browser.request(started.authorization_url));
    // "Use another account" on the consent page: sign-out, remembering where to resume.
    await record('sign-out', browser.json('/auth/logout', { oauth_query: login.search.slice(1) }));
  });
  afterAll(() => secure.harness.close());

  const named = (fragment: string) => seen.filter(({ line }) => line.includes(fragment));

  describe('CASA 2.3.1 session cookies are Secure', () => {
    test('the session cookie is Secure with the __Secure- prefix', () => {
      const session = named('session_token=').filter(({ step }) => step === 'sign-in');
      expect(session.length, 'CASA 2.3.1: no session cookie on sign-in').toBeGreaterThan(0);
      for (const { line } of session) {
        expect(line, 'CASA 2.3.1: session cookie name').toMatch(/^__Secure-/);
        expect(line, 'CASA 2.3.1: session cookie Secure').toMatch(/;\s*Secure/i);
      }
    });

    test('every cookie the server sets is Secure, its own included', () => {
      for (const fragment of [
        'better-auth.session_token=',
        'embassy_resume=',
        'embassy_mobile_login=',
        'embassy_return=',
      ])
        expect(
          named(fragment).length,
          `CASA 2.3.1: no ${fragment} cookie was seen to check`,
        ).toBeGreaterThan(0);
      for (const { step, line } of seen)
        expect(line, `CASA 2.3.1: not Secure (${step}): ${line}`).toMatch(/;\s*Secure/i);
    });
  });

  describe('CASA 2.3.2 session cookies are HttpOnly', () => {
    test('the session cookie is HttpOnly and SameSite=Lax', () => {
      for (const { line } of named('session_token=').filter(({ step }) => step === 'sign-in')) {
        expect(line, 'CASA 2.3.2: session cookie HttpOnly').toMatch(/;\s*HttpOnly/i);
        expect(line, 'CASA 2.3.2: session cookie SameSite').toMatch(/;\s*SameSite=Lax/i);
      }
    });

    test('every cookie the server sets is HttpOnly, its own included', () => {
      expect(seen.length).toBeGreaterThan(0);
      for (const { step, line } of seen)
        expect(line, `CASA 2.3.2: not HttpOnly (${step}): ${line}`).toMatch(/;\s*HttpOnly/i);
    });
  });
});

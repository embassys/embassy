/**
 * Sign-in with Google and with Apple (D190), against fake Google and Apple
 * token endpoints and keys: the admin's setup, joining an existing account
 * by a verified address, invitations and open sign-up, the identity lock
 * (D138), Apple's form post and signed client secret, turning passwords off
 * with only these, the sign-in page going straight to the only provider, and
 * linking a subject from code for people brought over from elsewhere.
 */
import type { SignInSetup } from '@embassys/contracts';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const GOOGLE_CLIENT = '123-abc.apps.googleusercontent.com';
const GOOGLE_SECRET = 'google-client-secret-value';
const APPLE_CLIENT = 'com.example.signin';
const APPLE_TEAM = 'TEAM123456';
const APPLE_KEY = 'KEY1234567';

type Claims = Record<string, unknown>;
type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

/**
 * Google or Apple: the authorization page (driven by the test), the token
 * endpoint and the keys, each at its real address.
 */
class FakeProvider {
  key!: KeyPair;
  jwk!: JWK;
  private codes = new Map<
    string,
    { challenge: string | null; redirectUri: string; nonce: string | null; claims: Claims }
  >();
  /** The client secrets the token endpoint was sent, newest last. */
  secrets: string[] = [];

  readonly id: 'google' | 'apple';
  readonly issuer: string;
  readonly authorizePage: string;
  readonly tokenUrl: string;
  readonly keysUrl: string;
  readonly clientId: string;

  constructor(
    id: 'google' | 'apple',
    issuer: string,
    authorizePage: string,
    tokenUrl: string,
    keysUrl: string,
    clientId: string,
  ) {
    this.id = id;
    this.issuer = issuer;
    this.authorizePage = authorizePage;
    this.tokenUrl = tokenUrl;
    this.keysUrl = keysUrl;
    this.clientId = clientId;
  }

  async init() {
    this.key = await generateKeyPair('RS256', { extractable: true });
    this.jwk = { ...(await exportJWK(this.key.publicKey)), kid: `${this.id}-k1`, alg: 'RS256' };
  }

  /** The person signs in at the provider: the code and state it sends back, and where to. */
  authorize(url: string, claims: Claims) {
    const target = new URL(url);
    expect(target.origin + target.pathname).toBe(this.authorizePage);
    const params = target.searchParams;
    expect(params.get('client_id')).toBe(this.clientId);
    expect(params.get('state')).toBeTruthy();
    const code = randomToken();
    this.codes.set(code, {
      challenge: params.get('code_challenge'),
      redirectUri: params.get('redirect_uri')!,
      nonce: params.get('nonce'),
      claims,
    });
    return {
      redirectUri: params.get('redirect_uri')!,
      code,
      state: params.get('state')!,
      params,
    };
  }

  async fetch(request: Request): Promise<Response | null> {
    const url = request.url.split('?')[0];
    if (url === this.keysUrl) return Response.json({ keys: [this.jwk] });
    if (url !== this.tokenUrl || request.method !== 'POST') return null;
    const form = new URLSearchParams(await request.text());
    const basic = request.headers.get('authorization');
    const [id, secret] = basic?.startsWith('Basic ')
      ? atob(basic.slice(6)).split(':').map(decodeURIComponent)
      : [form.get('client_id'), form.get('client_secret')];
    this.secrets.push(secret ?? '');
    if (id !== this.clientId) return Response.json({ error: 'invalid_client' }, { status: 401 });
    if (this.id === 'google' && secret !== GOOGLE_SECRET)
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    const pending = this.codes.get(form.get('code') ?? '');
    this.codes.delete(form.get('code') ?? '');
    if (!pending || form.get('redirect_uri') !== pending.redirectUri)
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (
      pending.challenge &&
      (await codeChallenge(form.get('code_verifier') ?? '')) !== pending.challenge
    )
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      ...(pending.nonce ? { nonce: pending.nonce } : {}),
      ...pending.claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.jwk.kid! })
      .setIssuer(this.issuer)
      .setAudience(this.clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(this.key.privateKey);
    return Response.json({
      access_token: randomToken(),
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    });
  }
}

const google = new FakeProvider(
  'google',
  'https://accounts.google.com',
  'https://accounts.google.com/o/oauth2/v2/auth',
  'https://oauth2.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v3/certs',
  GOOGLE_CLIENT,
);
const apple = new FakeProvider(
  'apple',
  'https://appleid.apple.com',
  'https://appleid.apple.com/auth/authorize',
  'https://appleid.apple.com/auth/token',
  'https://appleid.apple.com/auth/keys',
  APPLE_CLIENT,
);
/** The admin's Sign in with Apple key. */
let appleKey: KeyPair;
let applePem: string;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);

const realFetch = globalThis.fetch;
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  for (const provider of [google, apple]) {
    const answer = await provider.fetch(request.clone());
    if (answer) return answer;
  }
  return new Response('unexpected', { status: 599 });
}
const theirs = (url: string) =>
  ['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'appleid.apple.com'].some(
    (host) => new URL(url).host === host,
  );

beforeAll(async () => {
  await google.init();
  await apple.init();
  appleKey = await generateKeyPair('ES256', { extractable: true });
  applePem = await exportPKCS8(appleKey.privateKey);
  // Better Auth reaches Google and Apple with the global fetch.
  vi.stubGlobal('fetch', (input: Request | string | URL, init?: RequestInit) =>
    theirs(input instanceof Request ? input.url : String(input))
      ? outbound(input, init)
      : realFetch(input, init),
  );
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: outbound,
      clientIp: () => crypto.randomUUID(),
    },
  }));
  await setUp(admin);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await harness.close();
});

async function saveGoogle(change: Record<string, string> = {}) {
  const response = await admin.json('/v1/admin/sign-in/google', {
    clientId: GOOGLE_CLIENT,
    clientSecret: GOOGLE_SECRET,
    signUp: 'invite',
    ...change,
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function saveApple(change: Record<string, string> = {}) {
  return admin.json('/v1/admin/sign-in/apple', {
    clientId: APPLE_CLIENT,
    teamId: APPLE_TEAM,
    keyId: APPLE_KEY,
    privateKey: applePem,
    signUp: 'invite',
    ...change,
  });
}

/** Signs in with Google in `browser`; answers where the callback sends them. */
async function withGoogle(browser: Browser, claims: Claims): Promise<string> {
  const started = await browser.json('/api/auth/sign-in/social', {
    provider: 'google',
    callbackURL: '/app/home',
    errorCallbackURL: '/app/login',
  });
  expect(started.status, await started.clone().text()).toBe(200);
  const { url } = (await started.json()) as { url: string };
  const back = google.authorize(url, claims);
  const target = new URL(back.redirectUri);
  target.searchParams.set('code', back.code);
  target.searchParams.set('state', back.state);
  const answer = await browser.request(target.href, {
    headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
  });
  expect(answer.status).toBe(302);
  return answer.headers.get('location')!;
}

/**
 * Signs in with Apple in `browser`: Apple posts the code back from its own
 * page, as a cross-site form, which carries none of the browser's cookies;
 * the server sends it on to the same address, which the browser then opens
 * with them.
 */
async function withApple(browser: Browser, claims: Claims): Promise<string> {
  const started = await browser.json('/api/auth/sign-in/social', {
    provider: 'apple',
    callbackURL: '/app/home',
    errorCallbackURL: '/app/login',
  });
  expect(started.status, await started.clone().text()).toBe(200);
  const { url } = (await started.json()) as { url: string };
  const back = apple.authorize(url, claims);
  expect(back.params.get('response_mode')).toBe('form_post');
  const posted = await new Browser(() => app).request(back.redirectUri, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://appleid.apple.com',
    },
    body: new URLSearchParams({ code: back.code, state: back.state }),
  });
  expect(posted.status, await posted.clone().text()).toBe(302);
  const answer = await browser.request(posted.headers.get('location')!, {
    headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
  });
  expect(answer.status).toBe(302);
  return answer.headers.get('location')!;
}

function refusal(code: string) {
  return expect.stringMatching(
    new RegExp(`^/app/login\\?error=${code}(&error_description=[^&]+)?$`),
  );
}

async function me(browser: Browser) {
  const response = await browser.request('/v1/me');
  return response.status === 200 ? ((await response.json()) as { email: string }) : null;
}

const googler = (email: string, more: Claims = {}): Claims => ({
  sub: `g-${email}`,
  email,
  email_verified: true,
  name: 'Someone',
  ...more,
});

describe('setting Google and Apple up', () => {
  test('saves Google with its secret sealed, and offers it on the sign-in page', async () => {
    await saveGoogle();
    const raw = await harness.storage.system.settings.get('settings');
    expect(raw).not.toContain(GOOGLE_SECRET);
    expect(JSON.parse(raw!).social.google).toMatchObject({ clientId: GOOGLE_CLIENT });
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup).toMatchObject({
      google: {
        clientId: GOOGLE_CLIENT,
        signUp: 'invite',
        redirectUri: `${BASE}/api/auth/callback/google`,
        available: true,
      },
      socialRedirectUris: { apple: `${BASE}/api/auth/callback/apple` },
      linkedWith: [],
    });
    expect(JSON.stringify(setup)).not.toContain(GOOGLE_SECRET);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({
      providers: [{ id: 'google', label: 'Google', sign_up: false }],
      password: true,
    });
  });

  test('refuses an Apple key that is not one, and seals the one that is', async () => {
    const wrong = await saveApple({ privateKey: 'not a key' });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { message: string }).message).toContain('.p8');
    const team = await saveApple({ teamId: 'short' });
    expect(team.status).toBe(400);
    const saved = await saveApple();
    expect(saved.status, await saved.clone().text()).toBe(200);
    const raw = await harness.storage.system.settings.get('settings');
    expect(raw).not.toContain('PRIVATE KEY');
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup.apple).toMatchObject({
      clientId: APPLE_CLIENT,
      teamId: APPLE_TEAM,
      keyId: APPLE_KEY,
      available: true,
    });
    expect(JSON.stringify(setup)).not.toContain('PRIVATE KEY');
    // Saving again without the key keeps it, for the same team and key.
    expect((await saveApple({ privateKey: '', signUp: 'open' })).status).toBe(200);
    await saveApple();
  });

  test('only an admin sees or changes them', async () => {
    const stranger = new Browser(() => app);
    expect((await stranger.json('/v1/admin/sign-in/google', {})).status).toBe(401);
    expect((await stranger.json('/v1/admin/sign-in/apple/delete', {})).status).toBe(401);
  });
});

describe('signing in with Google', () => {
  test('joins the account with the same verified address, and keeps it by its subject', async () => {
    const browser = new Browser(() => app);
    const link = await linkOf(
      await admin.json('/v1/admin/invites', { email: 'bea@example.com', role: 'member' }),
    );
    const token = new URL(link).pathname.split('/').pop()!;
    expect(
      (
        await browser.json('/v1/invites/accept', {
          token,
          name: 'Bea',
          password: 'bea-password-1',
        })
      ).status,
    ).toBe(200);
    const fresh = new Browser(() => app);
    expect(await withGoogle(fresh, googler('Bea@example.com', { sub: 'bea-g' }))).toBe('/app/home');
    expect(await me(fresh)).toMatchObject({ email: 'bea@example.com' });
    // Another Google account given the same address later does not get in (D138).
    const other = new Browser(() => app);
    expect(await withGoogle(other, googler('bea@example.com', { sub: 'someone-else' }))).toEqual(
      refusal('identity_link_required'),
    );
    expect(await me(other)).toBeNull();
  });

  test('never joins an account when Google did not verify the address', async () => {
    const browser = new Browser(() => app);
    expect(
      await withGoogle(browser, googler(ADMIN.email, { sub: 'x', email_verified: false })),
    ).toEqual(refusal('account_not_linked'));
    expect(await me(browser)).toBeNull();
  });

  test('makes an account only for an invitation, unless sign-up is open', async () => {
    const browser = new Browser(() => app);
    expect(await withGoogle(browser, googler('carl@example.com'))).toEqual(refusal('not_invited'));
    expect(await harness.storage.accounts.byEmail('carl@example.com')).toBeNull();
    // An invitation makes the account, with its role.
    await linkOf(
      await admin.json('/v1/admin/invites', { email: 'cleo@example.com', role: 'admin' }),
    );
    expect(await withGoogle(browser, googler('cleo@example.com'))).toBe('/app/home');
    expect(await harness.storage.accounts.byEmail('cleo@example.com')).toMatchObject({
      role: 'admin',
    });
    await saveGoogle({ signUp: 'open', clientSecret: '' });
    const carl = new Browser(() => app);
    expect(await withGoogle(carl, googler('carl@example.com'))).toBe('/app/home');
    expect(await me(carl)).toMatchObject({ email: 'carl@example.com' });
    // Open sign-up still needs a verified address.
    const dora = new Browser(() => app);
    expect(await withGoogle(dora, googler('dora@example.com', { email_verified: false }))).toEqual(
      refusal('email_not_verified'),
    );
    await saveGoogle({ signUp: 'invite', clientSecret: '' });
  });
});

describe('signing in with Apple', () => {
  test('comes back by a form post, with a client secret signed by the admin’s key', async () => {
    await linkOf(
      await admin.json('/v1/admin/invites', { email: 'eve@example.com', role: 'member' }),
    );
    const browser = new Browser(() => app);
    expect(
      await withApple(browser, {
        sub: 'apple-eve',
        email: 'eve@example.com',
        // Apple says so as text.
        email_verified: 'true',
      }),
    ).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: 'eve@example.com' });
    const { payload, protectedHeader } = await jwtVerify(
      apple.secrets.at(-1)!,
      appleKey.publicKey,
      { issuer: APPLE_TEAM, audience: 'https://appleid.apple.com', subject: APPLE_CLIENT },
    );
    expect(protectedHeader).toMatchObject({ alg: 'ES256', kid: APPLE_KEY });
    // Valid for about six months, the most Apple allows.
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(180 * 24 * 3600);
  });

  test('an address Apple hides is a new address: no account unless sign-up is open', async () => {
    const browser = new Browser(() => app);
    expect(
      await withApple(browser, {
        sub: 'apple-hidden',
        email: 'x1y2@privaterelay.appleid.com',
        email_verified: true,
      }),
    ).toEqual(refusal('not_invited'));
  });
});

describe('passwords off with only Google and Apple', () => {
  test('needs the admin’s own account to sign in with one of them first', async () => {
    const refused = await admin.json('/v1/admin/sign-in/passwords/off', {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toContain('Google or Apple');
    const account = await harness.storage.accounts.byEmail(ADMIN.email);
    const fresh = new Browser(() => app);
    // The admin joins by signing in with Google with their verified address.
    expect(await withGoogle(fresh, googler(ADMIN.email, { sub: 'admin-g' }))).toBe('/app/home');
    expect(await me(fresh)).toMatchObject({ email: ADMIN.email });
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup.linkedWith).toEqual(['google']);
    expect(account).not.toBeNull();
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ password: false });
    expect((await new Browser(() => app).signIn(ADMIN.email, ADMIN.password)).status).toBe(403);
  });

  test('with Google the only way in, the sign-in page opens Google itself', async () => {
    expect((await admin.json('/v1/admin/sign-in/apple/delete', {})).status).toBe(200);
    const page = await new Browser(() => app).request('/app/login?next=/app/home', {
      headers: { accept: 'text/html' },
    });
    expect(page.status).toBe(302);
    const location = new URL(page.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    // Google takes none of OpenID Connect's hints.
    expect(location.searchParams.has('screen_hint')).toBe(false);
  });

  test('removing the last provider turns passwords on again', async () => {
    expect((await admin.json('/v1/admin/sign-in/google/delete', {})).status).toBe(200);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ password: true, providers: [] });
    expect((await new Browser(() => app).signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  });
});

describe('a Google sign-in linked from code (D76, D190)', () => {
  test('finds the account by Google’s subject alone', async () => {
    await saveGoogle();
    const { createAuth } = await import('@embassys/auth');
    const auth = createAuth({
      publicUrl: BASE,
      secret: SECRET.repeat(2),
      storage: harness.storage,
      fetchClientMetadata: outbound,
    });
    // Removing Google forgot every sign-in with it, so Carl is linked again here.
    const carl = await harness.storage.accounts.byEmail('carl@example.com');
    expect(await auth.accounts.linkSignIn(carl!.id, 'google', 'g-carl')).toBe('linked');
    expect(await auth.accounts.linkSignIn(carl!.id, 'google', 'g-carl')).toBe('already');
    // A second subject for him, or his subject for someone else, is refused.
    await expect(auth.accounts.linkSignIn(carl!.id, 'google', 'another')).rejects.toThrow();
    const cleo = await harness.storage.accounts.byEmail('cleo@example.com');
    await expect(auth.accounts.linkSignIn(cleo!.id, 'google', 'g-carl')).rejects.toThrow();
    // Google then signs him in by the subject, whatever address it sends.
    const browser = new Browser(() => app);
    expect(await withGoogle(browser, googler('carl.new@example.com', { sub: 'g-carl' }))).toBe(
      '/app/home',
    );
    expect(await me(browser)).toMatchObject({ email: 'carl@example.com' });
  });
});

/**
 * Sign-in with an OpenID Connect provider (D62), against a fake provider with
 * its own discovery document, signing keys and token endpoint: the admin's
 * setup, signing in to an existing account, joining by invitation or by open
 * sign-up, the refusals that guard against taking over someone's account
 * (unverified addresses, a forged or replayed token, a broken state), turning
 * passwords off, and the phone apps' `/auth/mobile/*` sign-in.
 */
import { idOf } from '@embassys/storage';
import { AccountError, createAuth, signedOAuthQuery } from '@embassys/auth';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { SignInSetup } from '@embassys/contracts';
import type { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import {
  createEmbassy,
  type ProviderPerson,
  type ProviderSignIn,
  type EmbassyHooks,
} from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const ISSUER = 'https://idp.test';
const CLIENT_ID = 'embassy-client';
const CLIENT_SECRET = 'idp-client-secret-value';

type Claims = Record<string, unknown>;
type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

/** A small OpenID Provider: discovery, keys, authorize (driven by the test), token and userinfo. */
class FakeProvider {
  key!: KeyPair;
  /** A key the provider does not publish, for forged tokens. */
  stranger!: KeyPair;
  jwk!: JWK;
  discovery: Record<string, unknown> = {};
  up = true;
  private codes = new Map<
    string,
    { challenge: string; redirectUri: string; nonce: string; claims: Claims; token: TokenChange }
  >();
  private userinfo = new Map<string, Claims>();
  /** Every authorization request's parameters, newest last. */
  authorizations: URLSearchParams[] = [];

  async init() {
    this.key = await generateKeyPair('RS256', { extractable: true });
    this.stranger = await generateKeyPair('RS256', { extractable: true });
    this.jwk = { ...(await exportJWK(this.key.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    this.discovery = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ['code'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: ['openid', 'email', 'profile'],
    };
  }

  /**
   * The person signs in at the provider: answers the address the browser is
   * sent back to, with a code for `claims`.
   */
  authorize(url: string, claims: Claims, token: TokenChange = {}): string {
    const target = new URL(url);
    expect(target.origin + target.pathname).toBe(`${ISSUER}/authorize`);
    const params = target.searchParams;
    this.authorizations.push(params);
    expect(params.get('client_id')).toBe(CLIENT_ID);
    expect(params.get('response_type')).toBe('code');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params.get('state')).toBeTruthy();
    expect(params.get('nonce')).toBeTruthy();
    expect(params.get('scope')!.split(' ')).toEqual(expect.arrayContaining(['openid', 'email']));
    const code = randomToken();
    this.codes.set(code, {
      challenge: params.get('code_challenge')!,
      redirectUri: params.get('redirect_uri')!,
      nonce: params.get('nonce')!,
      claims,
      token,
    });
    const back = new URL(params.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', token.state ?? params.get('state')!);
    return back.href;
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.up) throw new TypeError('fetch failed');
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/openid-configuration') return Response.json(this.discovery);
    if (url.pathname === '/jwks') return Response.json({ keys: [this.jwk] });
    if (url.pathname === '/userinfo') {
      const claims = this.userinfo.get(request.headers.get('authorization') ?? '');
      return claims ? Response.json(claims) : new Response('no', { status: 401 });
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const basic = request.headers.get('authorization');
      const [id, secret] = basic?.startsWith('Basic ')
        ? atob(basic.slice(6)).split(':').map(decodeURIComponent)
        : [form.get('client_id'), form.get('client_secret')];
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET)
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      const pending = this.codes.get(form.get('code') ?? '');
      this.codes.delete(form.get('code') ?? '');
      if (!pending || form.get('grant_type') !== 'authorization_code')
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      if (form.get('redirect_uri') !== pending.redirectUri)
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      if ((await codeChallenge(form.get('code_verifier') ?? '')) !== pending.challenge)
        return Response.json(
          { error: 'invalid_grant', error_description: 'pkce' },
          { status: 400 },
        );
      const accessToken = randomToken();
      const { token } = pending;
      if (token.userinfo) this.userinfo.set(`Bearer ${accessToken}`, token.userinfo);
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        nonce: token.nonce ?? pending.nonce,
        ...pending.claims,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(token.issuer ?? ISSUER)
        .setAudience(token.audience ?? CLIENT_ID)
        .setIssuedAt(now)
        .setExpirationTime(token.expired ? now - 600 : now + 300)
        .sign(token.forged ? this.stranger.privateKey : this.key.privateKey);
      return Response.json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        ...(token.noIdToken ? {} : { id_token: idToken }),
      });
    }
    return new Response('not found', { status: 404 });
  }
}

/** What the provider gets wrong on purpose. */
interface TokenChange {
  nonce?: string;
  issuer?: string;
  audience?: string;
  forged?: boolean;
  expired?: boolean;
  noIdToken?: boolean;
  /** Sent back to the server instead of the real state. */
  state?: string;
  /** What the userinfo endpoint answers for this sign-in. */
  userinfo?: Claims;
}

const idp = new FakeProvider();
let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;

/** Every outbound call: the fake provider, else nothing. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (new URL(request.url).origin === ISSUER) return idp.fetch(request);
  return new Response('unexpected', { status: 599 });
}

const realFetch = globalThis.fetch;
beforeAll(async () => {
  await idp.init();
  // Better Auth's plugin and jose read discovery and keys with the global fetch.
  vi.stubGlobal('fetch', (input: Request | string | URL, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : input).origin === ISSUER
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
      // Every request its own address: the sign-in limit is not what these test.
      clientIp: () => crypto.randomUUID(),
    },
  }));
  await setUp(admin);
  // Registration is off until the admin turns it on (D132).
  expect((await admin.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await harness.close();
});
afterEach(() => {
  idp.up = true;
});

const admin = new Browser(() => app);

/** Saves the provider on the admin page. */
async function saveProvider(change: Record<string, string> = {}) {
  const response = await admin.json('/v1/admin/sign-in', {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    label: 'Acme',
    scopes: '',
    signUp: 'invite',
    ...change,
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** The person signs in with the provider in `browser`; answers where the callback sends them. */
async function signInWith(
  browser: Browser,
  claims: Claims,
  token: TokenChange = {},
  body: Record<string, unknown> = {},
): Promise<string> {
  const started = await browser.json('/api/auth/sign-in/social', {
    provider: 'oidc',
    callbackURL: '/app/home',
    errorCallbackURL: '/app/login',
    ...body,
  });
  expect(started.status, await started.clone().text()).toBe(200);
  const { url } = (await started.json()) as { url: string };
  // The provider sends the browser back: a navigation, as a browser makes it.
  const back = await browser.request(idp.authorize(url, claims, token), {
    headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
  });
  expect(back.status).toBe(302);
  return back.headers.get('location')!;
}

/** Where a refusal sends the browser: the sign-in page with Better Auth's code and its sentence. */
function refusal(code: string) {
  return expect.stringMatching(
    new RegExp(`^/app/login\\?error=${code}(&error_description=[^&]+)?$`),
  );
}

const person = (email: string, more: Claims = {}): Claims => ({
  sub: `sub-${email}`,
  email,
  email_verified: true,
  name: 'Someone',
  ...more,
});

async function me(browser: Browser) {
  const response = await browser.request('/v1/me');
  return response.status === 200
    ? ((await response.json()) as { email: string; handle: string; handle_confirmed: boolean })
    : null;
}

async function signUpRule(rule: 'invite' | 'open') {
  await saveProvider({ signUp: rule, clientSecret: '' });
}

describe('setting the provider up', () => {
  test('checks the issuer’s discovery document before saving', async () => {
    const wrong = await admin.json('/v1/admin/sign-in/check', { issuer: 'https://idp.test/other' });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { message: string }).message).toContain('discovery document');
    const plain = await admin.json('/v1/admin/sign-in/check', { issuer: 'http://idp.test' });
    expect(plain.status).toBe(400);
    const good = await admin.json('/v1/admin/sign-in/check', { issuer: `${ISSUER}/` });
    expect(good.status).toBe(200);
    expect(((await good.json()) as { notice: string }).notice).toContain('RS256');
  });

  test('refuses a provider without PKCE S256 or signed ID tokens', async () => {
    const saved = { ...idp.discovery };
    try {
      idp.discovery = { ...saved, code_challenge_methods_supported: ['plain'] };
      const plain = await admin.json('/v1/admin/sign-in/check', { issuer: ISSUER });
      expect(((await plain.json()) as { message: string }).message).toContain('PKCE');
      idp.discovery = { ...saved, id_token_signing_alg_values_supported: [] };
      const unsigned = await admin.json('/v1/admin/sign-in/check', { issuer: ISSUER });
      expect(unsigned.status).toBe(400);
    } finally {
      idp.discovery = saved;
    }
  });

  test('saves it with the secret sealed and shows the redirect URI to register', async () => {
    await saveProvider();
    const raw = await harness.storage.system.settings.get('settings');
    expect(raw).not.toContain(CLIENT_SECRET);
    expect(JSON.parse(raw!).oidc).toMatchObject({ issuer: ISSUER, clientId: CLIENT_ID });
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup).toMatchObject({
      redirectUri: `${BASE}/api/auth/callback/oidc`,
      signInUrl: `${BASE}/app/login`,
      oidc: { issuer: ISSUER, clientId: CLIENT_ID, label: 'Acme', signUp: 'invite' },
      available: true,
      password: true,
      linked: false,
    });
    expect(JSON.stringify(setup)).not.toContain(CLIENT_SECRET);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({
      oidc: { label: 'Acme', sign_up: false, available: true },
      password: true,
    });
  });

  test('only an admin sees or changes it', async () => {
    const stranger = new Browser(() => app);
    expect((await stranger.request('/v1/admin/sign-in')).status).toBe(401);
    expect((await stranger.json('/v1/admin/sign-in/delete', {})).status).toBe(401);
  });
});

describe('signing in on the web', () => {
  test('joins the existing account with the same verified address', async () => {
    await signUpRule('invite');
    const browser = new Browser(() => app);
    // Someone the admin invited, who chose a password.
    const link = await linkOf(
      await admin.json('/v1/admin/invites', { email: 'bea@example.com', role: 'member' }),
    );
    const token = new URL(link).pathname.split('/').pop()!;
    const accepted = await browser.json('/v1/invites/accept', {
      token,
      name: 'Bea',
      password: 'bea-password-1',
    });
    expect(accepted.status).toBe(200);
    const back = await signInWith(browser, person('Bea@Example.com', { sub: 'bea-sub' }));
    expect(back).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: 'bea@example.com' });
    // The next time the provider's subject alone finds her, whatever address it sends.
    const again = new Browser(() => app);
    expect(
      await signInWith(
        again,
        person('bea.new@example.com', { sub: 'bea-sub', email_verified: false }),
      ),
    ).toBe('/app/home');
    expect(await me(again)).toMatchObject({ email: 'bea@example.com' });
    // Another subject with her verified address does not join her account (D138).
    const other = new Browser(() => app);
    expect(await signInWith(other, person('bea@example.com', { sub: 'someone-else' }))).toEqual(
      refusal('identity_link_required'),
    );
    expect(await me(other)).toBeNull();
  });

  test('never joins an account when the provider did not verify the address', async () => {
    const browser = new Browser(() => app);
    const back = await signInWith(
      browser,
      person(ADMIN.email, { sub: 'attacker', email_verified: false }),
    );
    expect(back).toEqual(refusal('account_not_linked'));
    expect(await me(browser)).toBeNull();
    // A missing claim counts as unverified too.
    const missing = await signInWith(
      browser,
      person(ADMIN.email, { sub: 'attacker', email_verified: undefined }),
    );
    expect(missing).toEqual(refusal('account_not_linked'));
    expect(await me(browser)).toBeNull();
  });

  test('makes no account for an address nobody invited, unless sign-up is open', async () => {
    await signUpRule('invite');
    const browser = new Browser(() => app);
    expect(await signInWith(browser, person('carl@example.com'))).toEqual(refusal('not_invited'));
    expect(await me(browser)).toBeNull();
    const people = (await (await admin.request('/v1/admin')).json()) as {
      people: { email: string }[];
    };
    expect(people.people.map((p) => p.email)).not.toContain('carl@example.com');

    await signUpRule('open');
    expect(await signInWith(browser, person('carl@example.com'))).toBe('/app/home');
    expect(await me(browser)).toMatchObject({
      email: 'carl@example.com',
      handle: 'carl',
      handle_confirmed: false,
    });
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ oidc: { sign_up: true } });
    await signUpRule('invite');
  });

  test('someone waiting for the owner’s approval, or declined, is not signed in (D146)', async () => {
    await signUpRule('open');
    const browser = new Browser(() => app);
    expect(await signInWith(browser, person('dana@example.com'))).toBe('/app/home');
    const account = await harness.storage.accounts.byEmail('dana@example.com');
    for (const [approval, code] of [
      ['pending', 'account_pending_approval'],
      ['declined', 'account_declined'],
    ] as const) {
      await harness.storage.accounts.setApproval(account!.id, approval);
      const later = new Browser(() => app);
      expect(await signInWith(later, person('dana@example.com'))).toEqual(refusal(code));
      expect(await me(later)).toBeNull();
    }
    await harness.storage.accounts.setApproval(account!.id, null);
    expect(await signInWith(new Browser(() => app), person('dana@example.com'))).toBe('/app/home');
    await signUpRule('invite');
  });

  test('open sign-up still needs a verified address', async () => {
    await signUpRule('open');
    const browser = new Browser(() => app);
    expect(
      await signInWith(browser, person('dora@example.com', { email_verified: false })),
    ).toEqual(refusal('email_not_verified'));
    expect(await me(browser)).toBeNull();
    await signUpRule('invite');
  });

  test('an invitation makes the account at the first sign-in, with its role, once', async () => {
    await signUpRule('invite');
    await admin.json('/v1/admin/invites', { email: 'eve@example.com', role: 'admin' });
    const browser = new Browser(() => app);
    expect(
      await signInWith(
        browser,
        person('eve@example.com'),
        {},
        {
          additionalParams: { screen_hint: 'sign-up' },
          loginHint: 'eve@example.com',
        },
      ),
    ).toBe('/app/home');
    expect(idp.authorizations.at(-1)!.get('screen_hint')).toBe('sign-up');
    expect(idp.authorizations.at(-1)!.get('login_hint')).toBe('eve@example.com');
    expect(await me(browser)).toMatchObject({ email: 'eve@example.com' });
    const data = (await (await admin.request('/v1/admin')).json()) as {
      people: { email: string; role: string }[];
      invites: { email: string }[];
    };
    expect(data.people.find((p) => p.email === 'eve@example.com')?.role).toBe('admin');
    expect(data.invites.map((i) => i.email)).not.toContain('eve@example.com');
  });

  test('asks userinfo whether the address is verified when the ID token does not say, for the same address only', async () => {
    await signUpRule('open');
    const browser = new Browser(() => app);
    expect(
      await signInWith(
        browser,
        { sub: 'jo-sub', email: 'jo@example.com' },
        { userinfo: { sub: 'jo-sub', email: 'jo@example.com', email_verified: true } },
      ),
    ).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: 'jo@example.com' });
    // Userinfo vouching for another address verifies nothing in the token.
    const other = new Browser(() => app);
    expect(
      await signInWith(
        other,
        { sub: 'ida-sub', email: ADMIN.email },
        { userinfo: { sub: 'ida-sub', email: 'ida@example.com', email_verified: true } },
      ),
    ).toEqual(refusal('account_not_linked'));
    expect(await me(other)).toBeNull();
    await signUpRule('invite');
  });

  test('reads the address from userinfo when the ID token has none, for the same subject only', async () => {
    await signUpRule('open');
    const browser = new Browser(() => app);
    const claims = { sub: 'fay-sub' };
    expect(
      await signInWith(browser, claims, {
        userinfo: { sub: 'fay-sub', email: 'fay@example.com', email_verified: true },
      }),
    ).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: 'fay@example.com' });
    const other = new Browser(() => app);
    expect(
      await signInWith(
        other,
        { sub: 'gus-sub' },
        {
          userinfo: { sub: 'someone-else', email: 'gus@example.com', email_verified: true },
        },
      ),
    ).toEqual(refusal('unable_to_get_user_info'));
    expect(await me(other)).toBeNull();
    await signUpRule('invite');
  });
});

describe('refusing a forged or replayed sign-in', () => {
  const cases: [string, TokenChange][] = [
    ['an ID token for another sign-in (nonce)', { nonce: 'not-the-nonce' }],
    ['an ID token signed with a key the provider does not publish', { forged: true }],
    ['an ID token for another client', { audience: 'someone-else' }],
    ['an ID token from another issuer', { issuer: 'https://evil.test' }],
    ['an expired ID token', { expired: true }],
    ['no ID token at all', { noIdToken: true }],
  ];
  for (const [name, token] of cases)
    test(`refuses ${name}`, async () => {
      const browser = new Browser(() => app);
      const back = await signInWith(browser, person(ADMIN.email, { sub: 'admin-sub' }), token);
      expect(back).toEqual(refusal('unable_to_get_user_info'));
      expect(await me(browser)).toBeNull();
    });

  test('refuses a state that is not this sign-in’s', async () => {
    const browser = new Browser(() => app);
    const back = await signInWith(browser, person(ADMIN.email, { sub: 'admin-sub' }), {
      state: 'forged-state',
    });
    expect(back).toContain('error=state_mismatch');
    expect(await me(browser)).toBeNull();
  });

  test('refuses a callback opened in another browser than the one that started', async () => {
    const started = await new Browser(() => app).json('/api/auth/sign-in/social', {
      provider: 'oidc',
      callbackURL: '/app/home',
      errorCallbackURL: '/app/login',
    });
    const { url } = (await started.json()) as { url: string };
    const victim = new Browser(() => app);
    const back = await victim.request(idp.authorize(url, person(ADMIN.email)));
    expect(back.headers.get('location')).toContain('error=state_mismatch');
    expect(await me(victim)).toBeNull();
  });

  test('refuses signing in with an ID token got elsewhere', async () => {
    const browser = new Browser(() => app);
    const token = await new SignJWT({ email: ADMIN.email, email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setSubject('admin-sub')
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idp.key.privateKey);
    const response = await browser.json('/api/auth/sign-in/social', {
      provider: 'oidc',
      idToken: { token },
    });
    expect(response.status).toBe(400);
    expect(await me(browser)).toBeNull();
  });

  test('never signs in to a stand-in for someone on another server', async () => {
    await signUpRule('open');
    const browser = new Browser(() => app);
    expect(await signInWith(browser, person('0b9c@remote.invalid', { sub: 'standin' }))).toEqual(
      refusal('not_invited'),
    );
    await signUpRule('invite');
  });
});

describe('passwords off', () => {
  test('needs the admin’s own account to sign in with the provider first', async () => {
    // With passwords on, the sign-in page is the page, offering both.
    expect((await new Browser(() => app).request('/app/login')).status).toBe(200);
    const refused = await admin.json('/v1/admin/sign-in/passwords/off', {});
    expect(refused.status).toBe(409);
    // The admin joins their account from the setup page.
    const linking = await admin.json('/api/auth/link-social', {
      provider: 'oidc',
      callbackURL: '/app/admin/sign-in?linked=1',
      errorCallbackURL: '/app/admin/sign-in',
    });
    expect(linking.status, await linking.clone().text()).toBe(200);
    const { url } = (await linking.json()) as { url: string };
    const back = await admin.request(idp.authorize(url, person(ADMIN.email, { sub: 'admin-sub' })));
    expect(back.headers.get('location')).toBe('/app/admin/sign-in?linked=1');
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup.linked).toBe(true);
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
  });

  test('refuses passwords everywhere and hides the form', async () => {
    const browser = new Browser(() => app);
    const refused = await browser.signIn(ADMIN.email, ADMIN.password);
    expect(refused.status).toBe(403);
    const info = await (await browser.request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ password: false, oidc: { label: 'Acme' } });
    const { id } = (await (await admin.request('/v1/me')).json()) as { id: string };
    const reset = await admin.json(`/v1/admin/people/${encodeURIComponent(id)}/reset-link`, {});
    expect(reset.status).toBe(409);
    // The admin still gets in, with the provider.
    expect(await signInWith(browser, person(ADMIN.email, { sub: 'admin-sub' }))).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: ADMIN.email });
    // The account menu has no Change password, and its page goes to the account settings.
    expect(await (await browser.request('/app/api/setup')).json()).toMatchObject({
      password: false,
    });
    const page = await browser.request('/account/password');
    expect(page.headers.get('location')).toBe('/app/account');
  });

  test('the sign-in page answers with the provider itself, and signs in through it', async () => {
    const browser = new Browser(() => app);
    const page = await browser.request('/app/login?signed_out=1&next=/app/you-share');
    expect(page.status).toBe(302);
    const target = new URL(page.headers.get('location')!);
    expect(target.searchParams.get('max_age')).toBe('0');
    // The provider comes back to the page the person was going to.
    const back = await browser.request(
      idp.authorize(target.href, person(ADMIN.email, { sub: 'admin-sub' })),
      {
        headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      },
    );
    expect(back.headers.get('location')).toBe('/app/you-share');
    expect(await me(browser)).toMatchObject({ email: ADMIN.email });
    // Signed in, the page is the app's, which goes on to the next page and not to the provider.
    const signedIn = await browser.request('/app/login');
    expect(signedIn.headers.get('location')).toMatch(/^\/app\/home/);
    // Somewhere other than a page of the app is Home, and only an asked-for screen is passed on.
    const elsewhere = await new Browser(() => app).request(
      '/app/login?next=https://evil.example/&screen_hint=other&prompt=none',
    );
    const started = new URL(elsewhere.headers.get('location')!);
    expect(started.searchParams.has('screen_hint')).toBe(false);
    expect(started.searchParams.has('max_age')).toBe(false);
    expect(started.searchParams.has('prompt')).toBe(false);
  });

  test('the sign-in page still shows a refusal, a prefetch and a provider that cannot be reached', async () => {
    const browser = new Browser(() => app);
    expect((await browser.request('/app/login?error=not_invited')).status).toBe(200);
    const prefetch = await browser.request('/app/login', {
      headers: { 'sec-purpose': 'prefetch' },
    });
    expect(prefetch.status).toBe(200);
    expect((await browser.request('/app/login', { method: 'HEAD' })).status).not.toBe(302);
  });

  test('an invitation then works by signing in with the provider only', async () => {
    const link = await linkOf(
      await admin.json('/v1/admin/invites', { email: 'hal@example.com', role: 'member' }),
    );
    const token = new URL(link).pathname.split('/').pop()!;
    const browser = new Browser(() => app);
    const invite = await (await browser.request(`/app/api/invites/${token}`)).json();
    expect(invite).toMatchObject({ oidc: { label: 'Acme' }, password: false });
    const accepted = await browser.json('/v1/invites/accept', {
      token,
      name: 'Hal',
      password: 'hal-password-1',
    });
    expect(accepted.status).toBe(403);
    expect(await signInWith(browser, person('hal@example.com'))).toBe('/app/home');
  });

  test('recovering with the deploy secret turns passwords on again', async () => {
    const browser = new Browser(() => app);
    const recovered = await browser.json('/recover', { secret: SECRET, email: ADMIN.email });
    expect(recovered.status).toBe(200);
    const info = await (await browser.request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ password: true });
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  });
});

/** How many short-lived values (sign-in states, links) the database holds. */
const verifications = async () => (await harness.db.select().from(schema.verification)).length;

/** The phone app's sign-in, as the Embassys apps start it. */
async function phoneStart(platform: 'ios' | 'android', screenHint: 'sign-in' | 'sign-up') {
  const verifier = randomToken(48);
  const state = randomToken();
  const started = await app.request(`${BASE}/auth/mobile/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challenge: await codeChallenge(verifier),
      state,
      screen_hint: screenHint,
      platform,
    }),
  });
  expect(started.status).toBe(200);
  const { authorization_url } = (await started.json()) as { authorization_url: string };
  return { verifier, state, authorization_url };
}

async function phoneFinish(browser: Browser, verifier: string, state: string, callback: string) {
  const handed = await browser.request(callback);
  const back = new URL(handed.headers.get('location')!);
  expect(back.searchParams.get('state')).toBe(state);
  const exchanged = await app.request(`${BASE}/auth/mobile/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: back.searchParams.get('code'), verifier }),
  });
  expect(exchanged.status).toBe(200);
  const { session_token } = (await exchanged.json()) as { session_token: string };
  const mine = await app.request(`${BASE}/v1/me`, {
    headers: { 'x-envoy-mobile-session': session_token },
  });
  return ((await mine.json()) as { email: string }).email;
}

describe('signing in on a phone', () => {
  test('with passwords on, the sign-in page offers the provider with the app’s hints', async () => {
    const { verifier, state, authorization_url } = await phoneStart('android', 'sign-up');
    const browser = new Browser(() => app);
    const opened = await browser.request(authorization_url);
    const login = new URL(opened.headers.get('location')!, BASE);
    expect(login.pathname).toBe('/app/login');
    expect(login.searchParams.get('next')).toBe('/app/mobile/return');
    expect(login.searchParams.get('screen_hint')).toBe('sign-up');
    expect(login.searchParams.get('max_age')).toBe('0');
    // The page's button, as the page sends it.
    const back = await signInWith(
      browser,
      person('bea@example.com', { sub: 'bea-sub' }),
      {},
      {
        callbackURL: '/app/mobile/return',
        additionalParams: { screen_hint: 'sign-up', max_age: '0' },
      },
    );
    expect(back).toBe('/app/mobile/return');
    expect(await phoneFinish(browser, verifier, state, back)).toBe('bea@example.com');
  });

  test('with passwords off, the browser goes straight to the provider', async () => {
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
    try {
      for (const [platform, hint] of [
        ['ios', 'sign-in'],
        ['android', 'sign-up'],
      ] as const) {
        const stored = await verifications();
        const { verifier, state, authorization_url } = await phoneStart(platform, hint);
        const browser = new Browser(() => app);
        const opened = await browser.request(authorization_url);
        expect(opened.status).toBe(302);
        // Before anyone signs in, the phone's start and the provider's state are kept in
        // the state and a cookie, not the database (D133).
        expect(await verifications()).toBe(stored);
        const provider = opened.headers.get('location')!;
        expect(provider.startsWith(`${ISSUER}/authorize?`)).toBe(true);
        const params = new URL(provider).searchParams;
        expect(params.get('screen_hint')).toBe(hint);
        expect(params.get('max_age')).toBe(platform === 'android' ? '0' : null);
        expect(params.get('redirect_uri')).toBe(`${BASE}/api/auth/callback/oidc`);
        const back = await browser.request(
          idp.authorize(provider, person(ADMIN.email, { sub: 'admin-sub' })),
        );
        expect(back.headers.get('location')).toBe('/app/mobile/return');
        expect(await phoneFinish(browser, verifier, state, '/app/mobile/return')).toBe(ADMIN.email);
      }
    } finally {
      expect((await admin.json('/v1/admin/sign-in/passwords/on', {})).status).toBe(200);
    }
  });

  test('a refusal comes back to the sign-in page with the app’s hints kept', async () => {
    await signUpRule('invite');
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
    try {
      const { authorization_url } = await phoneStart('android', 'sign-up');
      const browser = new Browser(() => app);
      const provider = (await browser.request(authorization_url)).headers.get('location')!;
      const back = await browser.request(idp.authorize(provider, person('ivy@example.com')));
      const login = new URL(back.headers.get('location')!, BASE);
      expect(login.pathname).toBe('/app/login');
      expect(login.searchParams.get('error')).toBe('not_invited');
      expect(login.searchParams.get('next')).toBe('/app/mobile/return');
      expect(login.searchParams.get('screen_hint')).toBe('sign-up');
    } finally {
      await admin.json('/v1/admin/sign-in/passwords/on', {});
    }
  });
});

describe('an assistant connecting', () => {
  test('signs its person in with the provider and goes on to consent', async () => {
    const registered = await app.request(`${BASE}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(registered.status).toBe(201);
    const { client_id } = (await registered.json()) as { client_id: string };
    const browser = new Browser(() => app);
    const start = await browser.request(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        scope: 'openid profile email offline_access',
        state: randomToken(),
        code_challenge: await codeChallenge(randomToken(48)),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
      })}`,
    );
    const login = new URL(start.headers.get('location')!, BASE);
    expect(login.pathname).toBe('/app/login');
    // The page's button carries the assistant's signed request, as Google's does.
    const back = await signInWith(
      browser,
      person(ADMIN.email, { sub: 'admin-sub' }),
      {},
      {
        oauth_query: login.search.slice(1),
      },
    );
    const consent = new URL(back, BASE);
    expect(consent.pathname).toBe('/app/consent');
    expect(consent.searchParams.get('client_id')).toBe(client_id);
  });

  test('with passwords off, the provider is opened straight away and the assistant still gets to consent', async () => {
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
    try {
      const registered = await app.request(`${BASE}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      });
      const { client_id } = (await registered.json()) as { client_id: string };
      const browser = new Browser(() => app);
      const start = await browser.request(
        `/api/auth/oauth2/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          scope: 'openid profile email offline_access',
          state: randomToken(),
          code_challenge: await codeChallenge(randomToken(48)),
          code_challenge_method: 'S256',
          resource: `${BASE}/mcp`,
        })}`,
      );
      const login = new URL(start.headers.get('location')!, BASE);
      expect(login.pathname).toBe('/app/login');
      // The sign-in page answers with the provider itself, as a browser opens it.
      const opened = await browser.request(login.pathname + login.search, {
        headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      });
      expect(opened.status).toBe(302);
      const provider = opened.headers.get('location')!;
      expect(provider.startsWith(`${ISSUER}/authorize?`)).toBe(true);
      const back = await browser.request(
        idp.authorize(provider, person(ADMIN.email, { sub: 'admin-sub' })),
        { headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' } },
      );
      const consent = new URL(back.headers.get('location')!, BASE);
      expect(consent.pathname).toBe('/app/consent');
      expect(consent.searchParams.get('client_id')).toBe(client_id);
    } finally {
      expect((await admin.json('/v1/admin/sign-in/passwords/on', {})).status).toBe(200);
    }
  });
});

/** Registers Claude on `on` and starts its authorization in `browser`: where it sends the browser. */
async function startClaude(on: Hono, browser: Browser) {
  const registered = await on.request(`${BASE}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const state = randomToken();
  const start = await browser.request(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'openid profile email offline_access',
      state,
      code_challenge: await codeChallenge(randomToken(48)),
      code_challenge_method: 'S256',
      resource: `${BASE}/mcp`,
    })}`,
  );
  return { client_id, state, location: new URL(start.headers.get('location')!, BASE) };
}

/** Who the consent page at `consent` says is signed in. */
async function consentFor(browser: Browser, consent: URL) {
  const asking = await browser.request(`/app/api/consent${consent.search}`);
  expect(asking.status).toBe(200);
  return ((await asking.json()) as { signed_in: { name: string; email: string } }).signed_in;
}

/** "Use another account" on the consent page: signs out with its signed request. */
async function useAnotherAccount(browser: Browser, consent: URL): Promise<URL> {
  const out = await browser.json('/auth/logout', { oauth_query: consent.search.slice(1) });
  expect(out.status).toBe(200);
  const { logout_url } = (await out.json()) as { logout_url: string };
  return new URL(logout_url, BASE);
}

describe('using another account on the consent page', () => {
  test('names who is signed in; signing out asks again for the same assistant, then consent is the other person’s', async () => {
    await signUpRule('open');
    try {
      const browser = new Browser(() => app);
      expect(
        await signInWith(browser, person('ann@example.com', { sub: 'ann', name: 'Ann Lee' })),
      ).toBe('/app/home');
      // Still signed in from before: straight to consent, which says as whom.
      const { client_id, state, location: consent } = await startClaude(app, browser);
      expect(consent.pathname).toBe('/app/consent');
      expect(await consentFor(browser, consent)).toEqual({
        name: 'Ann Lee',
        email: 'ann@example.com',
      });
      const login = await useAnotherAccount(browser, consent);
      expect(await me(browser)).toBeNull();
      // The same request, signed again, at the sign-in page, with the page's own hint beside it.
      expect(login.pathname).toBe('/app/login');
      expect(login.searchParams.get('signed_out')).toBe('1');
      expect(login.searchParams.get('client_id')).toBe(client_id);
      expect(login.searchParams.get('state')).toBe(state);
      expect(login.searchParams.get('sig')).not.toBe(consent.searchParams.get('sig'));
      const signed = signedOAuthQuery(login.search)!;
      expect(new URLSearchParams(signed).has('signed_out')).toBe(false);
      // With passwords on, the page itself, offering the provider and passwords.
      const page = await browser.request(login.pathname + login.search, {
        headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      });
      expect(page.status).toBe(200);
      const back = await signInWith(
        browser,
        person('bob@example.com', { sub: 'bob', name: 'Bob Stone' }),
        {},
        { oauth_query: signed, additionalParams: { max_age: '0' } },
      );
      expect(idp.authorizations.at(-1)!.get('max_age')).toBe('0');
      const again = new URL(back, BASE);
      expect(again.pathname).toBe('/app/consent');
      expect(again.searchParams.get('state')).toBe(state);
      expect(await consentFor(browser, again)).toEqual({
        name: 'Bob Stone',
        email: 'bob@example.com',
      });
    } finally {
      await signUpRule('invite');
    }
  });

  test('with passwords off, the sign-in page opens the provider asking again, and consent is the other person’s', async () => {
    await signUpRule('open');
    expect((await admin.json('/v1/admin/sign-in/passwords/off', {})).status).toBe(200);
    try {
      const browser = new Browser(() => app);
      expect(await signInWith(browser, person('cara@example.com', { sub: 'cara' }))).toBe(
        '/app/home',
      );
      const { client_id, location: consent } = await startClaude(app, browser);
      expect(await consentFor(browser, consent)).toMatchObject({ email: 'cara@example.com' });
      const login = await useAnotherAccount(browser, consent);
      expect(login.pathname).toBe('/app/login');
      const opened = await browser.request(login.pathname + login.search, {
        headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      });
      expect(opened.status).toBe(302);
      const provider = new URL(opened.headers.get('location')!);
      expect(provider.origin + provider.pathname).toBe(`${ISSUER}/authorize`);
      // The provider shows its account choice instead of signing the browser back in.
      expect(provider.searchParams.get('max_age')).toBe('0');
      const back = await browser.request(
        idp.authorize(provider.href, person('dan@example.com', { sub: 'dan', name: 'Dan' })),
        { headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' } },
      );
      const again = new URL(back.headers.get('location')!, BASE);
      expect(again.pathname).toBe('/app/consent');
      expect(again.searchParams.get('client_id')).toBe(client_id);
      expect(await consentFor(browser, again)).toEqual({ name: 'Dan', email: 'dan@example.com' });
    } finally {
      expect((await admin.json('/v1/admin/sign-in/passwords/on', {})).status).toBe(200);
      await signUpRule('invite');
    }
  });

  test('a request that does not start again is an ordinary sign-out', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    for (const oauth_query of ['client_id=nobody&response_type=code', 'nothing', 42]) {
      const out = await browser.json('/auth/logout', { oauth_query });
      expect(await out.json()).toEqual({ logout_url: '/app/login?signed_out=1' });
    }
  });
});

describe('a sign-in linked from code (D76)', () => {
  /** What code that brings people over uses: Embassy's auth on the same database. */
  const auth = () =>
    createAuth({
      publicUrl: BASE,
      secret: SECRET,
      storage: harness.storage,
      fetchClientMetadata: outbound,
    });

  test('the provider’s subject alone signs in to the account, verified address or not', async () => {
    await signUpRule('invite');
    const carried = await auth().accounts.create({
      email: 'carried@example.com',
      name: 'Carried',
      role: 'member',
    });
    expect(await auth().accounts.linkOidcSignIn(carried.id, 'carried-sub')).toBe('linked');
    expect(await auth().accounts.linkOidcSignIn(carried.id, 'carried-sub')).toBe('already');
    const browser = new Browser(() => app);
    const back = await signInWith(
      browser,
      person('someone.else@example.com', { sub: 'carried-sub', email_verified: false }),
    );
    expect(back).toBe('/app/home');
    expect(await me(browser)).toMatchObject({ email: 'carried@example.com' });
  });

  test('refuses a subject that is another account’s, or a second subject', async () => {
    const other = await auth().accounts.create({
      email: 'other@example.com',
      name: 'Other',
      role: 'member',
    });
    await expect(auth().accounts.linkOidcSignIn(other.id, 'carried-sub')).rejects.toBeInstanceOf(
      AccountError,
    );
    expect(await auth().accounts.linkOidcSignIn(other.id, 'other-sub')).toBe('linked');
    await expect(auth().accounts.linkOidcSignIn(other.id, 'other-sub-2')).rejects.toMatchObject({
      reason: 'signed_in_elsewhere',
    });
    await expect(
      auth().accounts.linkOidcSignIn(idOf('user', crypto.randomUUID()), 'x'),
    ).rejects.toMatchObject({
      reason: 'not_found',
    });
  });
});

describe('signing out of the provider too (D80)', () => {
  /** This server on the same database, with an `onSignOut` hook. */
  const withHook = (onSignOut: EmbassyHooks['onSignOut']) =>
    createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: outbound,
        fetchClientMetadata: outbound,
        clientIp: () => crypto.randomUUID(),
      },
      hooks: { onSignOut },
    });

  test('sends the browser to the provider’s logout, with the tokens of the last sign-in', async () => {
    await signUpRule('open');
    const seen: {
      idToken: string | null;
      accessToken: string | null;
      returnTo: string;
      agent: string | null;
    }[] = [];
    const embassy = await withHook(async ({ tokens, returnTo, request }) => {
      seen.push({ ...tokens, returnTo, agent: request.headers.get('user-agent') });
      return `${ISSUER}/logout?return_to=${encodeURIComponent(returnTo)}`;
    });
    const browser = new Browser(() => embassy.app);
    expect(await signInWith(browser, person('leaving@example.com'))).toBe('/app/home');
    const out = await browser.request('/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Leaving/1.0' },
      body: '{}',
    });
    const back = `${BASE}/app/login?signed_out=1`;
    expect(await out.json()).toEqual({
      logout_url: `${ISSUER}/logout?return_to=${encodeURIComponent(back)}`,
    });
    expect(seen).toEqual([
      {
        idToken: expect.stringMatching(/^ey/),
        accessToken: expect.any(String),
        returnTo: back,
        agent: 'Leaving/1.0',
      },
    ]);
    expect(await me(browser)).toBeNull();
  });

  test('comes back to the restarted sign-in when an assistant’s consent page uses another account', async () => {
    await signUpRule('open');
    const returns: string[] = [];
    const embassy = await withHook(async ({ returnTo }) => {
      returns.push(returnTo);
      return `${ISSUER}/logout?return_to=${encodeURIComponent(returnTo)}`;
    });
    const browser = new Browser(() => embassy.app);
    expect(await signInWith(browser, person('switching@example.com'))).toBe('/app/home');
    const { location: consent } = await startClaude(embassy.app, browser);
    const out = await browser.json('/auth/logout', { oauth_query: consent.search.slice(1) });
    const { logout_url } = (await out.json()) as { logout_url: string };
    const returnTo = new URL(returns[0]!);
    expect(returnTo.origin + returnTo.pathname).toBe(`${BASE}/app/login`);
    expect(returnTo.searchParams.get('signed_out')).toBe('1');
    expect(signedOAuthQuery(returnTo.search)).toBeTruthy();
    expect(logout_url).toBe(`${ISSUER}/logout?return_to=${encodeURIComponent(returns[0]!)}`);
    expect(await me(browser)).toBeNull();
  });

  test('resumes the assistant’s authorization when the provider’s logout only returns to its own default', async () => {
    await signUpRule('open');
    const returns: string[] = [];
    // As WorkOS: the logout comes back only to a registered address, never to returnTo.
    const embassy = await withHook(async ({ returnTo }) => {
      returns.push(returnTo);
      return `${ISSUER}/logout?return_to=${encodeURIComponent(`${BASE}/auth/login`)}`;
    });
    const browser = new Browser(() => embassy.app);
    expect(await signInWith(browser, person('resuming@example.com'))).toBe('/app/home');
    const { location: consent } = await startClaude(embassy.app, browser);
    expect(
      (await browser.json('/auth/logout', { oauth_query: consent.search.slice(1) })).status,
    ).toBe(200);
    const navigate = { headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' } };
    // The provider sends the browser to the server's default sign-in address.
    const login = await browser.request('/auth/login', navigate);
    expect(login.headers.get('location')).toBe('/app/login');
    const resumed = await browser.request('/app/login', navigate);
    expect(resumed.status).toBe(302);
    const restarted = new URL(resumed.headers.get('location')!, BASE);
    expect(restarted.href).toBe(returns[0]);
    expect(signedOAuthQuery(restarted.search)).toBeTruthy();
    // Once: the next visit to the sign-in page is an ordinary one.
    expect((await browser.request('/app/login', navigate)).status).toBe(200);
  });

  test('ends only this server’s session when the hook gives no https:// address', async () => {
    for (const answer of ['javascript:alert(1)', null]) {
      const embassy = await withHook(async () => answer);
      const browser = new Browser(() => embassy.app);
      expect(await signInWith(browser, person('leaving@example.com'))).toBe('/app/home');
      const out = await browser.json('/auth/logout', {});
      expect(await out.json()).toEqual({ logout_url: '/app/login?signed_out=1' });
      expect(await me(browser)).toBeNull();
    }
  });
});

describe('the deployment’s own sign-in with the provider (D81)', () => {
  const OWN_AUTHORIZE = `${ISSUER}/own/authorize?provider=own`;
  /** Codes the provider gave, with the challenge, as its own API would keep them. */
  const codes = new Map<string, { challenge: string; person: ProviderPerson | null }>();
  const exchanges: Parameters<ProviderSignIn['exchange']>[0][] = [];
  const signIn: ProviderSignIn = {
    authorizationUrl: OWN_AUTHORIZE,
    async exchange(input) {
      exchanges.push(input);
      const pending = codes.get(input.code);
      codes.delete(input.code);
      if (!pending || (await codeChallenge(input.codeVerifier ?? '')) !== pending.challenge)
        return null;
      return pending.person;
    },
  };
  const withOwn = (hooks: EmbassyHooks = {}) =>
    createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: outbound,
        fetchClientMetadata: outbound,
        clientIp: () => crypto.randomUUID(),
      },
      hooks: { ...hooks, signIn },
    });

  /** Signs in through the provider's own page; answers where the callback sends the browser. */
  async function ownSignIn(
    browser: Browser,
    person: ProviderPerson | null,
    body: Record<string, unknown> = {},
  ): Promise<{ location: string; params: URLSearchParams }> {
    const started = await browser.json('/api/auth/sign-in/social', {
      provider: 'oidc',
      callbackURL: '/app/home',
      errorCallbackURL: '/app/login',
      ...body,
    });
    expect(started.status, await started.clone().text()).toBe(200);
    const target = new URL(((await started.json()) as { url: string }).url);
    expect(target.origin + target.pathname).toBe(`${ISSUER}/own/authorize`);
    const params = target.searchParams;
    const code = randomToken();
    codes.set(code, { challenge: params.get('code_challenge')!, person });
    const back = new URL(params.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', params.get('state')!);
    const answer = await browser.request(back.href, {
      headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
    });
    expect(answer.status).toBe(302);
    return { location: answer.headers.get('location')!, params };
  }

  const own = (email: string, more: Partial<ProviderPerson> = {}): ProviderPerson => ({
    subject: `own-${email}`,
    email,
    emailVerified: true,
    name: 'Own Person',
    accessToken: `access-${email}`,
    ...more,
  });

  test('goes to the provider’s own page and signs in with what the exchange answers', async () => {
    await signUpRule('open');
    const embassy = await withOwn();
    const browser = new Browser(() => embassy.app);
    const { location, params } = await ownSignIn(
      browser,
      own('own@example.com', { email: 'Own@Example.com' }),
      {
        additionalParams: { max_age: '0' },
      },
    );
    expect(location).toBe('/app/home');
    expect(params.get('provider')).toBe('own');
    expect(params.get('client_id')).toBe(CLIENT_ID);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('max_age')).toBe('0');
    expect(exchanges.at(-1)).toMatchObject({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: `${BASE}/api/auth/callback/oidc`,
      codeVerifier: expect.any(String),
    });
    expect(await me(browser)).toMatchObject({ email: 'own@example.com' });
    // A later sign-in finds the account by its subject, whatever address comes.
    const again = new Browser(() => embassy.app);
    const moved = own('own@example.com', { email: 'moved@example.com', emailVerified: false });
    expect((await ownSignIn(again, moved)).location).toBe('/app/home');
    expect(await me(again)).toMatchObject({ email: 'own@example.com' });
  });

  test('an assistant’s sign-in through the provider’s own page still goes on to consent', async () => {
    await signUpRule('open');
    const embassy = await withOwn();
    const registered = await embassy.app.request(`${BASE}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const browser = new Browser(() => embassy.app);
    const start = await browser.request(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        scope: 'openid profile email offline_access',
        state: randomToken(),
        code_challenge: await codeChallenge(randomToken(48)),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
      })}`,
    );
    const login = new URL(start.headers.get('location')!, BASE);
    const { location } = await ownSignIn(browser, own('assistant-owner@example.com'), {
      oauth_query: login.search.slice(1),
    });
    const consent = new URL(location, BASE);
    expect(consent.pathname).toBe('/app/consent');
    expect(consent.searchParams.get('client_id')).toBe(client_id);
  });

  test('the sign-out hook gets the tokens the exchange answered', async () => {
    const seen: (string | null)[] = [];
    const embassy = await withOwn({
      onSignOut: async ({ tokens }) => {
        seen.push(tokens.accessToken);
        return null;
      },
    });
    const browser = new Browser(() => embassy.app);
    expect((await ownSignIn(browser, own('own@example.com'))).location).toBe('/app/home');
    await browser.json('/auth/logout', {});
    expect(seen).toEqual(['access-own@example.com']);
  });

  test('refuses what the exchange refuses and an address it has not verified', async () => {
    const embassy = await withOwn();
    const refused = await ownSignIn(new Browser(() => embassy.app), null);
    expect(refused.location).toEqual(refusal('unable_to_get_user_info'));
    const failing = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: outbound,
        fetchClientMetadata: outbound,
        clientIp: () => crypto.randomUUID(),
      },
      hooks: {
        signIn: {
          authorizationUrl: OWN_AUTHORIZE,
          exchange: () => Promise.reject(new Error('down')),
        },
      },
    });
    const thrown = await ownSignIn(new Browser(() => failing.app), own('own@example.com'));
    expect(thrown.location).toEqual(refusal('unable_to_get_user_info'));
    const unverified = await ownSignIn(
      new Browser(() => embassy.app),
      own('stranger@example.com', { emailVerified: false }),
    );
    expect(unverified.location).toEqual(refusal('email_not_verified'));
  });
});

describe('when the provider changes or fails', () => {
  test('a provider that does not answer hides its button and leaves passwords working', async () => {
    idp.up = false;
    // A settings change rebuilds the server, which looks for the provider again.
    await admin.json('/v1/admin/server', {
      serverName: 'Family',
      publicUrl: BASE,
      contact: '',
      privacyUrl: '',
      termsUrl: '',
    });
    const browser = new Browser(() => app);
    const info = await (await browser.request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ oidc: { available: false }, password: true });
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  });

  test('another issuer or client forgets every sign-in with the old one', async () => {
    await saveProvider({ clientId: 'another-client' });
    const setup = (await (await admin.request('/v1/admin/sign-in')).json()) as SignInSetup;
    expect(setup.linked).toBe(false);
    expect(setup.password).toBe(true);
    await saveProvider();
  });

  test('removing the provider turns passwords on and forgets its sign-ins', async () => {
    const removed = await admin.json('/v1/admin/sign-in/delete', {});
    expect(removed.status).toBe(200);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).toMatchObject({ oidc: null, password: true });
    const started = await new Browser(() => app).json('/api/auth/sign-in/social', {
      provider: 'oidc',
      callbackURL: '/app/home',
    });
    expect(started.status).toBe(404);
  });
});

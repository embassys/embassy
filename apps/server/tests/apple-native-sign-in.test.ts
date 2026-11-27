/**
 * The apps' own Sign in with Apple (D250), against a fake Apple: the nonce
 * sealed by the server, the identity token Apple gives the app, the code the
 * server exchanges, the phone session that comes back, every refusal writing
 * nothing, the HTTP ID-token sign-in still refused, and deleting the account
 * revoking its sign-in at Apple as the app's client.
 */
import { appleNonceHash } from '@embassys/auth';
import { randomToken } from '@embassys/connector-sdk';
import { people } from '@embassys/people';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import {
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  importJWK,
  jwtVerify,
  SignJWT,
  type JWK,
} from 'jose';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, SECRET } from './helpers.ts';

const SERVICES_ID = 'com.example.signin';
const APP_ID = 'com.example.app';
const TEAM = 'TEAM123456';
const KEY_ID = 'KEY1234567';
const APPLE = 'https://appleid.apple.com';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
type Claims = Record<string, unknown>;

/** Apple as an app and the server meet it: its keys, its tokens for the app, its token and revocation endpoints. */
class FakeApple {
  key!: KeyPair;
  jwk!: JWK;
  /** The team's Sign in with Apple key, whose public half checks the client secrets. */
  teamKey!: KeyPair;
  /** Codes Apple gave the app, each for a person, taken once. */
  private codes = new Map<string, Claims>();
  /** What the revocation endpoint was sent. */
  revoked: { clientId: string; token: string; hint: string }[] = [];
  /** Refresh tokens Apple issued, by subject. */
  refreshTokens = new Map<string, string>();

  async init() {
    this.key = await generateKeyPair('RS256', { extractable: true });
    this.jwk = { ...(await exportJWK(this.key.publicKey)), kid: 'apple-k1', alg: 'RS256' };
    this.teamKey = await generateKeyPair('ES256', { extractable: true });
  }

  /** An identity token as Apple signs one, for the app unless `aud` says otherwise. */
  async token(claims: Claims, key: KeyPair = this.key): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ email_verified: true, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: this.jwk.kid! })
      .setIssuer(APPLE)
      .setAudience((claims.aud as string | undefined) ?? APP_ID)
      .setIssuedAt((claims.iat as number | undefined) ?? now)
      .setExpirationTime(now + 600)
      .sign(key.privateKey);
  }

  /** What the app gets from Apple's sheet: the token made with the nonce's hash, and a code. */
  async signIn(nonce: string, claims: Claims) {
    const code = randomToken();
    this.codes.set(code, claims);
    return {
      identityToken: await this.token({ nonce: await appleNonceHash(nonce), ...claims }),
      code,
    };
  }

  private async clientSecretOk(secret: string, clientId: string) {
    try {
      const { payload, protectedHeader } = await jwtVerify(
        secret,
        await importJWK(await exportJWK(this.teamKey.publicKey), 'ES256'),
        { issuer: TEAM, audience: APPLE, subject: clientId },
      );
      return protectedHeader.kid === KEY_ID && Boolean(payload.exp);
    } catch {
      return false;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = request.url.split('?')[0];
    if (url === `${APPLE}/auth/keys`) return Response.json({ keys: [this.jwk] });
    const form = new URLSearchParams(await request.text());
    const clientId = form.get('client_id') ?? '';
    if (!(await this.clientSecretOk(form.get('client_secret') ?? '', clientId)))
      return Response.json({ error: 'invalid_client' }, { status: 400 });
    if (url === `${APPLE}/auth/token`) {
      const claims = this.codes.get(form.get('code') ?? '');
      this.codes.delete(form.get('code') ?? '');
      if (!claims || clientId !== APP_ID)
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const refresh = `refresh-${randomToken()}`;
      this.refreshTokens.set(claims.sub as string, refresh);
      return Response.json({
        access_token: `access-${randomToken()}`,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refresh,
        id_token: await this.token({ ...claims, aud: clientId }),
      });
    }
    if (url === `${APPLE}/auth/revoke`) {
      this.revoked.push({
        clientId,
        token: form.get('token') ?? '',
        hint: form.get('token_type_hint') ?? '',
      });
      return new Response(null, { status: 200 });
    }
    return new Response('unexpected', { status: 599 });
  }
}

const apple = new FakeApple();
let harness: Awaited<ReturnType<typeof testStorage>>;
/** A server of its own, whose apps sign in only on the web. */
let other: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let plain: Hono;

const fetchFor = (input: Request | string | URL, init?: RequestInit) =>
  apple.fetch(new Request(input, init));

/** The app's calls: no cookies; its session, once it has one, in `X-Envoy-Mobile-Session`. */
function call(
  server: Hono,
  path: string,
  init: { body?: unknown; token?: string; method?: string } = {},
) {
  const headers = new Headers();
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  if (init.token) headers.set('x-envoy-mobile-session', init.token);
  return Promise.resolve(
    server.request(`${BASE}${path}`, {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

async function nonceFrom(server = app): Promise<string> {
  const started = await call(server, '/auth/mobile/apple/start', { body: { platform: 'ios' } });
  expect(started.status, await started.clone().text()).toBe(200);
  expect(started.headers.get('cache-control')).toBe('no-store');
  return ((await started.json()) as { nonce: string }).nonce;
}

/** The app's whole sign-in: the nonce, Apple's sheet, and what it sends the server. */
async function signIn(claims: Claims, change: (body: Record<string, unknown>) => void = () => {}) {
  const nonce = await nonceFrom();
  const { identityToken, code } = await apple.signIn(nonce, claims);
  const body: Record<string, unknown> = {
    nonce,
    identity_token: identityToken,
    authorization_code: code,
    platform: 'ios',
  };
  change(body);
  return { response: await call(app, '/auth/mobile/apple', { body }), body };
}

const kai = { sub: '001234.kai', email: people.kai.email };

async function server(storage: Awaited<ReturnType<typeof testStorage>>, appIds?: string[]) {
  return (
    await createEmbassy({
      secret: SECRET,
      storage: storage.storage,
      settings: {
        publicUrl: BASE,
        apple: {
          clientId: SERVICES_ID,
          teamId: TEAM,
          keyId: KEY_ID,
          privateKey: await exportPKCS8(apple.teamKey.privateKey),
          ...(appIds ? { appIds } : {}),
        },
      },
      platform: {
        fetch: fetchFor,
        fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
        clientIp: () => crypto.randomUUID(),
      },
    })
  ).app;
}

beforeAll(async () => {
  await apple.init();
  harness = await testStorage();
  other = await testStorage();
  app = await server(harness, [APP_ID]);
  plain = await server(other);
});
afterAll(async () => {
  await harness.close();
  await other.close();
});

describe('the apps’ own Sign in with Apple', () => {
  test('the sign-in page says the apps sign in with Apple themselves', async () => {
    const answer = (await (await call(app, '/app/api/sign-in')).json()) as {
      providers: Record<string, unknown>[];
    };
    expect(answer.providers).toEqual([
      { id: 'apple', label: 'Apple', sign_up: true, native: true },
    ]);
    const without = (await (await call(plain, '/app/api/sign-in')).json()) as {
      providers: Record<string, unknown>[];
    };
    expect(without.providers).toEqual([{ id: 'apple', label: 'Apple', sign_up: true }]);
  });

  test('signs in with a phone session, the account made as the web sign-in makes it', async () => {
    const { response } = await signIn(kai, (body) => {
      body.given_name = 'Kai';
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { session_token: token, expires_in: seconds } = (await response.json()) as {
      session_token: string;
      expires_in: number;
    };
    expect(seconds).toBe(30 * 24 * 60 * 60);
    const me = await call(app, '/v1/me', { token });
    expect(me.status).toBe(200);
    const first = (await me.json()) as { id: string };
    expect(first).toMatchObject({ email: people.kai.email, display_name: 'Kai' });
    // Signing in again is the same person, without the name Apple sends only once.
    const again = await signIn(kai);
    expect(again.response.status).toBe(200);
    const second = (await again.response.json()) as { session_token: string };
    const same = await call(app, '/v1/me', { token: second.session_token });
    expect(await same.json()).toMatchObject({ id: first.id, display_name: 'Kai' });
  });

  test('the same request twice signs in once: Apple takes each code once', async () => {
    const riley = { sub: '001234.riley', email: people.riley.email };
    const first = await signIn(riley);
    expect(first.response.status).toBe(200);
    const replay = await call(app, '/auth/mobile/apple', { body: first.body });
    expect(await replay.json()).toMatchObject({ reason: 'invalid_apple_sign_in' });
    expect(replay.status).toBe(401);
  });

  test('a server whose apps do not sign in with Apple says so', async () => {
    const started = await call(plain, '/auth/mobile/apple/start', { body: { platform: 'ios' } });
    expect(started.status).toBe(404);
    expect(await started.json()).toMatchObject({ reason: 'apple_sign_in_off' });
    const sent = await call(plain, '/auth/mobile/apple', {
      body: { nonce: 'n', identity_token: 't', authorization_code: 'c' },
    });
    expect(sent.status).toBe(404);
  });

  test('deleting the account revokes its Sign in with Apple, as the app’s client', async () => {
    const olive = { sub: '001234.olive', email: people.olive.email };
    const { response } = await signIn(olive);
    const { session_token: token } = (await response.json()) as { session_token: string };
    apple.revoked = [];
    const deleted = await call(app, '/v1/me', { token, method: 'DELETE' });
    expect(deleted.status).toBe(202);
    expect(apple.revoked).toEqual([
      { clientId: APP_ID, token: apple.refreshTokens.get(olive.sub)!, hint: 'refresh_token' },
    ]);
  });
});

describe('CASA 3.2.1 the apps’ Sign in with Apple checks its token, nonce and code', () => {
  test('a token, nonce or code that is not right signs nobody in and makes nobody', async () => {
    const noor = { sub: '001234.noor', email: people.noor.email };
    const forged = await generateKeyPair('RS256', { extractable: true });
    const refusals: [string, (body: Record<string, unknown>) => Promise<void> | void][] = [
      ['a nonce this server did not seal', (body) => void (body.nonce = randomToken())],
      [
        'a token made with another nonce',
        async (body) => {
          body.identity_token = await apple.token({
            ...noor,
            nonce: await appleNonceHash(await nonceFrom()),
          });
        },
      ],
      [
        'a token made for another app',
        async (body) => {
          body.identity_token = await apple.token({
            ...noor,
            aud: 'com.example.other',
            nonce: await appleNonceHash(body.nonce as string),
          });
        },
      ],
      [
        'a token Apple did not sign',
        async (body) => {
          body.identity_token = await apple.token(
            { ...noor, nonce: await appleNonceHash(body.nonce as string) },
            forged,
          );
        },
      ],
      [
        'a token over an hour old',
        async (body) => {
          body.identity_token = await apple.token({
            ...noor,
            nonce: await appleNonceHash(body.nonce as string),
            iat: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
          });
        },
      ],
      ['a code Apple did not give', (body) => void (body.authorization_code = randomToken())],
      [
        'a code Apple gave for someone else',
        async (body) => {
          body.authorization_code = (
            await apple.signIn(await nonceFrom(), { sub: '001234.other' })
          ).code;
        },
      ],
    ];
    for (const [what, change] of refusals) {
      const nonce = await nonceFrom();
      const { identityToken, code } = await apple.signIn(nonce, noor);
      const body: Record<string, unknown> = {
        nonce,
        identity_token: identityToken,
        authorization_code: code,
      };
      await change(body);
      const refused = await call(app, '/auth/mobile/apple', { body });
      expect(refused.status, what).toBe(401);
      expect(await refused.json(), what).toMatchObject({ reason: 'invalid_apple_sign_in' });
    }
    expect(await harness.storage.accounts.byEmail(people.noor.email)).toBeNull();
  });

  test('an ID token sent to Better Auth over HTTP is still refused', async () => {
    const nonce = await nonceFrom();
    const { identityToken } = await apple.signIn(nonce, {
      sub: '001234.ada',
      email: people.ada.email,
    });
    const response = await app.request(`${BASE}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ provider: 'apple', idToken: { token: identityToken, nonce } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'id_token_sign_in_disabled' });
    expect(await harness.storage.accounts.byEmail(people.ada.email)).toBeNull();
  });
});

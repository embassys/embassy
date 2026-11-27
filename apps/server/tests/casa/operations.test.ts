/**
 * Google CASA AL1, configuration and operations (6.2.1 to 6.7.1): what the
 * product passed with, pinned so a change that undoes it fails here naming
 * the test case. Errors reach the client without a stack, CORS trusts no
 * origin with credentials, the log holds no credential, signing out expires
 * the session cookies, and provider tokens are sealed under a key the
 * database alone cannot give.
 */
import {
  Keyring,
  KeyringError,
  secretRootKey,
  type LimitedCall,
  type RootKey,
} from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import type { SettingsStore } from '@embassys/storage';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { trace } from '../../src/api.ts';
import { onError } from '../../src/errors.ts';
import { tokenHash } from '../../src/hashing.ts';
import { createEmbassy, type Embassy } from '../../src/index.ts';
import type { LogFields } from '../../src/log.ts';
import type { Env } from '../../src/principal.ts';
import { ADMIN, assistantToken, BASE, Browser, SECRET, setUp } from '../helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const WEB_APP = 'https://web.example.com';
const GOOGLE_ACCESS = 'ya29.casa-plain-access';
const GOOGLE_REFRESH = '1//casa-plain-refresh';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const lines: { event: string; fields?: LogFields }[] = [];
const limited: LimitedCall[] = [];
const emails: { to: string[]; text: string }[] = [];
/** The scopes Google grants: those the server asked for. */
let granted = '';
/** An assistant's access token, from the first test that lets one in. */
let assistantAccess = '';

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
  if (url.href === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: GOOGLE_ACCESS,
      refresh_token: GOOGLE_REFRESH,
      expires_in: 3600,
      scope: granted,
    });
  if (url.hostname === 'openidconnect.googleapis.com')
    return Response.json({ sub: 'g-casa', email: 'casa@example.com' });
  return new Response('unexpected', { status: 599 });
}

const owner = new Browser(() => app);

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: outbound,
      log: {
        error: (event, fields) => lines.push({ event, fields }),
        warn: (event, fields) => lines.push({ event, fields }),
      },
    },
    clients: { webApps: [WEB_APP] },
    security: {
      throttle: (call) => {
        limited.push(call);
        return null;
      },
    },
    hooks: {
      routes: (outer) =>
        outer.get('/casa/fails', () => {
          throw new TypeError('Cannot read properties of undefined (reading "casa")');
        }),
    },
  });
  app = embassy.app;
  await setUp(owner);
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  expect(
    (
      await owner.json('/v1/admin/connectors/google', {
        clientId: 'test.apps.googleusercontent.com',
        clientSecret: 'google-secret',
      })
    ).status,
  ).toBe(200);
  expect(
    (await owner.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <auth@example.com>' }))
      .status,
  ).toBe(200);
  expect((await owner.json('/v1/admin/email-codes/on', {})).status).toBe(200);
});
afterAll(() => harness.close());

/** Settings in memory, as the keyring keeps its data key. */
function memorySettings(): SettingsStore {
  const values = new Map<string, string>();
  return {
    get: async (key) => values.get(key) ?? null,
    async create(key, value) {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    async swap(key, expected, value) {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      return true;
    },
    put: async (key, value) => void values.set(key, value),
  };
}

const preflight = (path: string, origin: string) =>
  app.request(`${BASE}${path}`, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });

describe('CASA 6.2.1 debug mode off', () => {
  test('an unexpected error reaches the client without its stack', async () => {
    const response = await app.request(`${BASE}/casa/fails`);
    expect(response.status, 'CASA 6.2.1: a 500').toBe(500);
    const text = await response.text();
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual([
      'error',
      'message',
      'reason',
      'trace_id',
    ]);
    for (const leak of ['TypeError', 'casa', ' at ', '.ts:', 'stack'])
      expect(text, `CASA 6.2.1: no "${leak}" in the body`).not.toContain(leak);
  });

  test('the server’s own routes answer a failure the same way', async () => {
    const inner = new Hono<Env>();
    inner.use('*', trace());
    inner.onError(onError({ error: () => {}, warn: () => {} }, () => {}));
    inner.get('/v1/boom', () => {
      throw new Error('select * from secrets failed at db-internal.example.com');
    });
    const response = await inner.request('/v1/boom');
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text, 'CASA 6.2.1').not.toContain('db-internal');
    expect(text).not.toContain(' at ');
  });
});

describe('CASA 6.3.1 origin not used for access control', () => {
  test('/mcp and /.well-known allow any origin, without credentials', async () => {
    for (const response of [
      await preflight('/mcp', 'https://evil.example'),
      await app.request(`${BASE}/.well-known/oauth-authorization-server/api/auth`, {
        headers: { origin: 'https://evil.example' },
      }),
    ]) {
      expect(response.headers.get('access-control-allow-origin'), 'CASA 6.3.1').toBe('*');
      expect(
        response.headers.get('access-control-allow-credentials'),
        'CASA 6.3.1: no credentials',
      ).toBeNull();
    }
  });

  test('/v1 answers CORS only to an exact allowlisted origin, without credentials', async () => {
    const allowed = await preflight('/v1/me', WEB_APP);
    expect(allowed.headers.get('access-control-allow-origin'), 'CASA 6.3.1').toBe(WEB_APP);
    expect(allowed.headers.get('access-control-allow-credentials')).toBeNull();
    for (const origin of [
      'https://evil.example',
      `${WEB_APP}.evil.example`,
      'http://web.example.com',
      'https://sub.web.example.com',
      'null',
    ])
      expect(
        (await preflight('/v1/me', origin)).headers.get('access-control-allow-origin'),
        `CASA 6.3.1: ${origin}`,
      ).toBeNull();
  });

  test('other paths send no CORS headers at all', async () => {
    for (const path of ['/api/auth/sign-in/email', '/auth/logout', '/app/api/sign-in', '/setup'])
      for (const origin of ['https://evil.example', WEB_APP]) {
        const response = await preflight(path, origin);
        expect(
          response.headers.get('access-control-allow-origin'),
          `CASA 6.3.1: ${path} from ${origin}`,
        ).toBeNull();
        expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      }
  });
});

describe('CASA 6.5.1 no credentials in logs', () => {
  test('signing in, letting an assistant in and calling /mcp log no token or password', async () => {
    lines.length = 0;
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, 'wrong-password-casa')).status).toBe(401);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const token = await assistantToken(() => app, browser, CLIENT, CALLBACK);
    assistantAccess = token;
    for (const bearer of [token, `${token.slice(0, -4)}AAAA`])
      await app.request(`${BASE}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      });
    await app.request(`${BASE}/casa/fails`, { headers: { authorization: `Bearer ${token}` } });
    const logged = JSON.stringify(lines);
    const session = browser.cookieList().map(([, value]) => value);
    for (const secret of [
      ADMIN.password,
      'wrong-password-casa',
      token,
      token.split('.')[2]!,
      ...session,
    ])
      expect(logged, 'CASA 6.5.1: a credential in the log').not.toContain(secret);
    // The failure is logged, so the check above read real lines.
    expect(lines.map((line) => line.event)).toContain('request.unhandled');
  });

  test('the limiter is told a hash of a credential, never the credential', async () => {
    const token = assistantAccess;
    limited.length = 0;
    await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    const told = JSON.stringify(limited);
    expect(told, 'CASA 6.5.1: the bearer token reached the limiter').not.toContain(token);
    expect(limited.map((call) => (call as { credential?: unknown }).credential)).toContain(
      await tokenHash(token),
    );
  });

  test('limits counted per address keep a keyed hash, not the address', async () => {
    const asking = new Browser(() => app);
    expect(
      (
        await asking.json('/api/auth/email-otp/send-verification-otp', {
          email: ADMIN.email,
          type: 'sign-in',
        })
      ).status,
    ).toBe(200);
    await asking.json('/api/auth/sign-in/email-otp', { email: ADMIN.email, otp: '2222AAAA' });
    await asking.signIn(ADMIN.email, 'wrong-password-casa');
    const keys = (await harness.db.select().from(schema.rateLimits)).map((row) => row.key);
    expect(keys.some((key) => key.startsWith('email-code:'))).toBe(true);
    expect(keys.some((key) => key.startsWith('sign-in-code:'))).toBe(true);
    for (const key of keys)
      expect(key, 'CASA 6.5.1: an address in a limiter key').not.toMatch(/@|example\.com/);
  });

  test('stored data that fails its schema is logged without its values', async () => {
    const logged: { event: string; fields?: LogFields }[] = [];
    const inner = new Hono<Env>();
    inner.use('*', trace());
    inner.onError(
      onError({ error: (event, fields) => logged.push({ event, fields }), warn() {} }, () => {}),
    );
    inner.get('/v1/row', (c) =>
      c.json(z.object({ token: z.number() }).parse({ token: 'ya29.casa-stored-secret' })),
    );
    expect((await inner.request('/v1/row')).status).toBe(500);
    expect(logged.map((line) => line.event)).toEqual(['internal.invalid_data']);
    expect(JSON.stringify(logged), 'CASA 6.5.1: a value in the log').not.toContain(
      'ya29.casa-stored-secret',
    );
  });
});

describe('CASA 6.6.1 browser storage cleared at logout', () => {
  test('signing out expires the session cookies and ends the session', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const held = browser.cookieList();
    const session = held.filter(([name]) => name.includes('session'));
    expect(session.length).toBeGreaterThan(0);
    const out = await browser.json('/auth/logout', {});
    expect(out.status).toBe(200);
    const cleared = out.headers.getSetCookie();
    for (const [name] of session) {
      const line = cleared.find((one) => one.startsWith(`${name}=`));
      expect(line, `CASA 6.6.1: ${name} is not cleared`).toBeDefined();
      expect(line, `CASA 6.6.1: ${name} expires`).toMatch(/Max-Age=0/i);
    }
    // The old cookie is refused afterwards.
    const old = await app.request(`${BASE}/v1/me`, {
      headers: { cookie: held.map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(old.status, 'CASA 6.6.1: the old session still works').toBe(401);
  });
});

describe('CASA 6.7.1 server-side secrets', () => {
  test('a connected account’s tokens are stored sealed', async () => {
    const started = await owner.request('/v1/connections/google/start', { method: 'POST' });
    expect(started.status).toBe(303);
    const google = new URL(started.headers.get('location')!);
    const state = google.searchParams.get('state')!;
    granted = google.searchParams.get('scope')!;
    const back = await owner.request(`/v1/connections/google/callback?state=${state}&code=c`);
    expect(back.status, await back.clone().text()).toBeLessThan(400);
    const rows = await harness.db.select().from(schema.connections);
    const row = rows.find((one) => one.subject === 'g-casa');
    expect(row, 'the connection was saved').toBeDefined();
    const stored = JSON.stringify(row);
    for (const plain of [GOOGLE_ACCESS, GOOGLE_REFRESH])
      expect(stored, 'CASA 6.7.1: a plaintext token in the database').not.toContain(plain);
    expect(row!.accessToken, 'CASA 6.7.1: sealed by the vault').toMatch(/^v1\./);
    expect(row!.refreshToken).toMatch(/^v1\./);
  });

  test('a data key sealed by the deployment’s root key does not open without it', async () => {
    const settings = memorySettings();
    const secret = crypto.randomUUID() + crypto.randomUUID();
    // A deployment's own root key (a key service), here another secret's.
    const service = secretRootKey(crypto.randomUUID() + crypto.randomUUID());
    const rootKey: RootKey = {
      seal: (key) => service.seal(key),
      open: (sealed) => service.open(sealed),
    };
    const keyring = await Keyring.open({ secret, settings, rootKey });
    const sealed = await keyring.vault.seal('ya29.casa', 'ctx');
    // The database and the deploy secret alone open nothing.
    await expect(
      Keyring.open({ secret, settings }),
      'CASA 6.7.1: opened without the root key',
    ).rejects.toThrow(KeyringError);
    await expect(Keyring.open({ secret, settings })).rejects.toThrow(
      'sealed by a root key this server was not given',
    );
    const again = await Keyring.open({ secret, settings, rootKey });
    expect(await again.vault.open(sealed, 'ctx')).toBe('ya29.casa');
  });
});

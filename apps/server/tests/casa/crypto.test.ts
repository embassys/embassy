/**
 * Google CASA AL1, cryptography (4.1.3, 4.1.4): what the product passed with,
 * pinned so a change that weakens it fails here naming the test case. The
 * vault seals with AES-256-GCM under a fresh 96-bit IV, bound to its record
 * by additional data, with a key derived by HKDF-SHA-256; the key that signs
 * tokens is replaced every 90 days and published 30 more (D229); a value that
 * does not open fails with an error carrying none of it, and anything
 * unexpected is answered with one generic body.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import {
  b64url,
  fromB64url,
  Keyring,
  SEALED,
  SealedValueError,
  secretRootKey,
  Vault,
  type RootKey,
} from '@embassys/core';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { SettingsStore } from '@embassys/storage';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import * as z from 'zod';
import {
  SIGNING_KEY_GRACE_SECONDS,
  SIGNING_KEY_SECONDS,
} from '../../../../packages/auth/src/auth.ts';
import { createEmbassy } from '../../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from '../helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;
/** What a route of the deployment's own throws: none of it may reach the caller. */
const DETAIL = 'connection refused by db-internal.example.com:5432 password=hunter2-hunter2';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;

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
    platform: { fetch: outbound, fetchClientMetadata: outbound, log: { error() {}, warn() {} } },
    hooks: {
      routes: (outer) =>
        outer.get('/casa/fails', () => {
          throw new Error(DETAIL);
        }),
    },
  }));
  await setUp(new Browser(() => app));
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

const randomSecret = () => crypto.randomUUID() + crypto.randomUUID();
const owner = { ownerId: 'u-casa', connector: 'google', subject: 'g-casa' };

/** The admin signs in (a session made now, by the clock) and an assistant signs in as them. */
async function accessToken(): Promise<string> {
  const browser = new Browser(() => app);
  expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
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
  if (!back.searchParams.has('code')) {
    const decided = (await (
      await browser.json('/api/auth/oauth2/consent', {
        accept: true,
        oauth_query: back.search.slice(1),
      })
    ).json()) as { url: string };
    back = new URL(decided.url);
  }
  const issued = await app.request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      redirect_uri: CALLBACK,
      client_id: CLIENT,
      code_verifier: verifier,
      resource: mcp,
    }),
  });
  expect(issued.status).toBe(200);
  return ((await issued.json()) as { access_token: string }).access_token;
}

const headerOf = (jwt: string) =>
  JSON.parse(atob(jwt.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
    kid: string;
    alg: string;
  };

async function published(): Promise<string[]> {
  const jwks = (await (await app.request(`${BASE}/api/auth/jwks`)).json()) as {
    keys: { kid: string }[];
  };
  return jwks.keys.map((key) => key.kid).sort();
}

describe('CASA 4.1.3 no weak cryptography', () => {
  test('the vault seals with AES-256-GCM: a 256-bit key, a 128-bit tag', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    await expect(
      Vault.fromBytes(new Uint8Array(16)),
      'CASA 4.1.3: the vault takes only a 32-byte (AES-256) key',
    ).rejects.toThrow('a vault key must be 32 bytes');
    const vault = await Vault.fromBytes(raw);
    const plaintext = 'ya29.casa-plain-token';
    const sealed = await vault.seal(plaintext, 'ctx');
    const [version, iv, data] = sealed.split('.');
    expect(version, 'CASA 4.1.3: sealed value format').toBe('v1');
    // Opened by Web Crypto's AES-GCM with the raw key: it is that cipher, nothing of our own.
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(iv!), additionalData: new TextEncoder().encode('ctx') },
      key,
      fromB64url(data!),
    );
    expect(new TextDecoder().decode(opened)).toBe(plaintext);
    expect(
      fromB64url(data!).length - plaintext.length,
      'CASA 4.1.3: a 16-byte (128-bit) GCM tag',
    ).toBe(16);
  });

  test('every value gets a fresh random 96-bit IV', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const ivs = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const iv = (await vault.seal('same value', 'ctx')).split('.')[1]!;
      expect(fromB64url(iv).length, 'CASA 4.1.3: the IV is 96 bits').toBe(12);
      ivs.add(iv);
    }
    expect(ivs.size, 'CASA 4.1.3: no IV is used twice').toBe(50);
  });

  test('a sealed value is bound to its record by additional data', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const box = vault.box(SEALED.accessToken, z.string());
    const sealed = await box.seal('ya29.casa', owner);
    expect(await box.open(sealed, owner)).toBe('ya29.casa');
    // Copied to another person's connection, it does not open.
    await expect(
      box.open(sealed, { ...owner, ownerId: 'u-other' }),
      'CASA 4.1.3: AAD binds the value to its row',
    ).rejects.toBeInstanceOf(SealedValueError);
  });

  test('the vault key is derived from the data key with HKDF-SHA-256', async () => {
    // A root key that keeps the data key it is given, so the test can derive it again.
    let dataKey: Uint8Array | null = null;
    const inner = secretRootKey(randomSecret());
    const capturing: RootKey = {
      seal: async (key) => {
        dataKey = new Uint8Array(key);
        return inner.seal(key);
      },
      open: (sealed) => inner.open(sealed),
    };
    const keyring = await Keyring.open({
      secret: randomSecret(),
      settings: memorySettings(),
      rootKey: capturing,
    });
    expect(dataKey!.length, 'CASA 4.1.3: the data key is 256 bits').toBe(32);
    const material = await crypto.subtle.importKey('raw', new Uint8Array(dataKey!), 'HKDF', false, [
      'deriveBits',
    ]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new TextEncoder().encode('embassy'),
        info: new TextEncoder().encode('embassy/seal/v1'),
      },
      material,
      256,
    );
    const derived = await Vault.fromBytes(new Uint8Array(bits));
    expect(
      await derived.open(await keyring.vault.seal('sealed by the keyring', 'ctx'), 'ctx'),
      'CASA 4.1.3: vault key = HKDF-SHA-256(data key, "embassy/seal/v1")',
    ).toBe('sealed by the keyring');
  });

  test('the signing key lasts 90 days and stays published 30 more (D229)', async () => {
    expect(SIGNING_KEY_SECONDS, 'CASA 4.1.3: signing key rotation interval').toBe(
      90 * 24 * 60 * 60,
    );
    expect(SIGNING_KEY_GRACE_SECONDS, 'CASA 4.1.3: signing key grace period').toBe(
      30 * 24 * 60 * 60,
    );
    const token = await accessToken();
    expect(headerOf(token).alg, 'CASA 4.1.3: access tokens are signed with EdDSA').toBe('EdDSA');
    const [key] = await harness.db.select().from(schema.jwks);
    // Better Auth reads the clock once for createdAt and again for expiresAt,
    // so the two can be a few milliseconds apart.
    const lifetime = key!.expiresAt!.getTime() - key!.createdAt.getTime();
    expect(
      Math.abs(lifetime - 90 * DAY),
      'CASA 4.1.3: a new signing key ends 90 days after it is made',
    ).toBeLessThan(1000);
  });
});

describe('CASA 4.1.4 cryptographic modules fail securely', () => {
  test('a tampered sealed value fails as SealedValueError with none of it in the error', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const box = vault.box(SEALED.accessToken, z.string());
    const plaintext = 'ya29.casa-secret-plain';
    const sealed = await box.seal(plaintext, owner);
    const [version, iv, data] = sealed.split('.');
    const bytes = fromB64url(data!);
    bytes[0]! ^= 1;
    const tampered = `${version}.${iv}.${b64url(bytes)}`;
    const failure = await box.open(tampered, owner).catch((error: unknown) => error);
    expect(failure, 'CASA 4.1.4: one error type for a value that does not open').toBeInstanceOf(
      SealedValueError,
    );
    const error = failure as SealedValueError;
    expect(error.problem, 'CASA 4.1.4: a failed tag is reported as forged').toBe('forged');
    expect(error.message).toBe('a sealed access token that does not open (forged)');
    const everything = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
    for (const part of [plaintext, data!, tampered.split('.')[2]!, iv!])
      expect(everything, 'CASA 4.1.4: no ciphertext, IV or plaintext in the error').not.toContain(
        part,
      );
    // Not a sealed value at all: the same error, another category.
    expect(await box.open('garbage', owner).catch((e: SealedValueError) => e.problem)).toBe(
      'unreadable',
    );
  });

  test('anything unexpected is answered with one generic 500 body', async () => {
    const response = await app.request(`${BASE}/casa/fails`);
    expect(response.status, 'CASA 4.1.4: an unexpected failure is a 500').toBe(500);
    const text = await response.text();
    expect(JSON.parse(text), 'CASA 4.1.4: the generic body').toEqual({
      error: 'internal_error',
      reason: 'internal_error',
      message: 'something went wrong handling this request',
      trace_id: expect.any(String),
    });
    expect(text, 'CASA 4.1.4: nothing of the failure reaches the caller').not.toContain('hunter2');
  });
});

describe('CASA 4.1.3 signing key rotation on a faked clock', () => {
  const start = Date.now() + 1000 * DAY;
  const at = (ms: number) => vi.setSystemTime(start + ms);
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  test('a replaced key is published exactly 30 days more, then leaves the JWKS', async () => {
    // A fresh key of its own, made now by the faked clock.
    await harness.db.delete(schema.jwks);
    at(0);
    const oldKey = headerOf(await accessToken()).kid;
    at(90 * DAY + MINUTE);
    const newKey = headerOf(await accessToken()).kid;
    expect(newKey, 'CASA 4.1.3: a new key signs after 90 days').not.toBe(oldKey);
    // The old key ended at 90 days; it stays published until 30 days after that.
    at(120 * DAY - MINUTE);
    expect(await published(), 'CASA 4.1.3: still published within the 30 days').toEqual(
      [newKey, oldKey].sort(),
    );
    at(120 * DAY + MINUTE);
    expect(await published(), 'CASA 4.1.3: gone once the 30 days are over').toEqual([newKey]);
  });
});

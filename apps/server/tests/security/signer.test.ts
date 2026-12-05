/**
 * Unified `security.signer` hook and ES512 token migration:
 * - One deployment-supplied `Signer` backs both OAuth JWT signing (`tokens`)
 *   and federation HTTP signatures (`federation`).
 * - Legacy EdDSA keys in the `jwks` table are retired immediately in favor of
 *   ES512 (or the external signer) while remaining published in `/api/auth/jwks`
 *   and accepted by `/mcp` during the 30-day grace window.
 */
import { loadPrivate, loadPublic, verify } from '@embassys/central';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import {
  appLinks,
  b64url,
  fromB64url,
  type ManagedSigningKey,
  type Signer,
  type SigningAlgorithm,
  type SigningPurpose,
} from '@embassys/core';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, describe, expect, test } from 'vite-plus/test';
import { federationFor } from '../../src/directory.ts';
import { createEmbassy } from '../../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from '../helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

async function clientMetadataFetch(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === CLIENT) {
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  }
  return new Response('unexpected', { status: 599 });
}

async function mintTokens(app: Hono): Promise<{ access_token: string; id_token?: string }> {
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
  const code = back.searchParams.get('code')!;
  const exchanged = await app.request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT,
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      resource: mcp,
    }),
  });
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as { access_token: string; id_token?: string };
}

async function mintAccessToken(app: Hono): Promise<string> {
  return (await mintTokens(app)).access_token;
}

function decodePart<T>(part: string): T {
  return JSON.parse(new TextDecoder().decode(fromB64url(part))) as T;
}

function headerOf(jwt: string): { alg?: string; kid?: string; typ?: string } {
  return decodePart<{ alg?: string; kid?: string; typ?: string }>(jwt.split('.')[0]!);
}

/** Simulates an external KMS-backed `Signer` in memory using WebCrypto keys. */
async function memorySigner(): Promise<{
  signer: Signer;
  tokenKeyId: string;
  tokenMlKeyId: string;
  federationSignCalls: number;
  tokenSignCalls: number;
  tokenKeyRefreshes: number;
  tokenKeyReads: number;
}> {
  const tokenPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-521' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const tokenPub = await crypto.subtle.exportKey('jwk', tokenPair.publicKey);
  const tokenMlPair = (await crypto.subtle.generateKey(
    { name: 'ML-DSA-65' } as unknown as AlgorithmIdentifier,
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const tokenMlPub = await crypto.subtle.exportKey('jwk', tokenMlPair.publicKey);
  const fedCurrent = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const fedPrevious = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const fedCurrentPub = await crypto.subtle.exportKey('jwk', fedCurrent.publicKey);
  const fedPreviousPub = await crypto.subtle.exportKey('jwk', fedPrevious.publicKey);
  const fedMlPair = (await crypto.subtle.generateKey(
    { name: 'ML-DSA-65' } as unknown as AlgorithmIdentifier,
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const fedMlPub = await crypto.subtle.exportKey('jwk', fedMlPair.publicKey);

  const state = {
    tokenSignCalls: 0,
    federationSignCalls: 0,
    tokenKeyRefreshes: 0,
    tokenKeyReads: 0,
  };
  const now = new Date();
  const tokenKey: ManagedSigningKey = {
    id: 'kms-es512-1',
    alg: 'ES512',
    publicKey: tokenPub,
    createdAt: now,
    async sign(message) {
      state.tokenSignCalls += 1;
      const copy = new Uint8Array(message.length);
      copy.set(message);
      return new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-512' }, tokenPair.privateKey, copy),
      );
    },
  };
  const tokenMlKey: ManagedSigningKey = {
    id: 'kms-mldsa65-token-1',
    alg: 'ML-DSA-65',
    publicKey: tokenMlPub,
    createdAt: now,
    async sign(message) {
      state.tokenSignCalls += 1;
      const copy = new Uint8Array(message.length);
      copy.set(message);
      return new Uint8Array(
        await crypto.subtle.sign(
          'ML-DSA-65' as unknown as AlgorithmIdentifier,
          tokenMlPair.privateKey,
          copy,
        ),
      );
    },
  };
  const fedKey: ManagedSigningKey = {
    id: 'kms-ed25519-current',
    alg: 'Ed25519',
    publicKey: fedCurrentPub,
    createdAt: now,
    async sign(message) {
      state.federationSignCalls += 1;
      const copy = new Uint8Array(message.length);
      copy.set(message);
      return new Uint8Array(await crypto.subtle.sign('Ed25519', fedCurrent.privateKey, copy));
    },
  };
  const fedOldKey: ManagedSigningKey = {
    id: 'kms-ed25519-previous',
    alg: 'Ed25519',
    publicKey: fedPreviousPub,
    createdAt: new Date(now.getTime() - 10_000),
    async sign() {
      throw new Error('retired key should not sign');
    },
  };

  const fedMlKey: ManagedSigningKey = {
    id: 'kms-mldsa65-current',
    alg: 'ML-DSA-65',
    publicKey: fedMlPub,
    createdAt: now,
    async sign(message) {
      state.federationSignCalls += 1;
      const copy = new Uint8Array(message.length);
      copy.set(message);
      return new Uint8Array(
        await crypto.subtle.sign(
          'ML-DSA-65' as unknown as AlgorithmIdentifier,
          fedMlPair.privateKey,
          copy,
        ),
      );
    },
  };

  const signer: Signer = {
    async keys(purpose: SigningPurpose, options?: { refresh?: boolean }) {
      if (purpose === 'tokens') {
        state.tokenKeyReads += 1;
        if (options?.refresh) state.tokenKeyRefreshes += 1;
        return [tokenMlKey, tokenKey];
      }
      return [fedKey, fedOldKey, fedMlKey];
    },
    async current(purpose: SigningPurpose, alg: SigningAlgorithm) {
      if (purpose === 'tokens' && alg === 'ES512') return tokenKey;
      if (purpose === 'tokens' && alg === 'ML-DSA-65') return tokenMlKey;
      if (purpose === 'federation' && alg === 'Ed25519') return fedKey;
      if (purpose === 'federation' && alg === 'ML-DSA-65') return fedMlKey;
      throw new Error(`unexpected ${purpose}/${alg}`);
    },
  };
  return {
    signer,
    tokenKeyId: tokenKey.id,
    tokenMlKeyId: tokenMlKey.id,
    get federationSignCalls() {
      return state.federationSignCalls;
    },
    get tokenSignCalls() {
      return state.tokenSignCalls;
    },
    get tokenKeyRefreshes() {
      return state.tokenKeyRefreshes;
    },
    get tokenKeyReads() {
      return state.tokenKeyReads;
    },
  };
}

describe('security.signer and ES512 token cutover', () => {
  const harnesses: Awaited<ReturnType<typeof testStorage>>[] = [];
  afterAll(async () => {
    for (const h of harnesses) await h.close();
  });

  test('OSS mode retires legacy EdDSA keys to ES512 while keeping them verifiable in JWKS', async () => {
    const harness = await testStorage();
    harnesses.push(harness);
    const { app } = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: clientMetadataFetch,
        fetchClientMetadata: clientMetadataFetch,
        log: { error() {}, warn() {} },
      },
    });
    await setUp(new Browser(() => app));

    // Seed a legacy EdDSA row with alg: null (as created before moving to ES512).
    const legacy = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const legacyPub = await exportJWK(legacy.publicKey);
    const legacyId = 'legacy-eddsa-key';
    await harness.db.delete(schema.jwks);
    await harness.db.insert(schema.jwks).values({
      id: legacyId,
      publicKey: JSON.stringify(legacyPub),
      privateKey: JSON.stringify(await exportJWK(legacy.privateKey)),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      alg: null,
      crv: null,
    });

    const token = await mintAccessToken(app);
    expect(headerOf(token).alg).toBe('ES512');
    expect(headerOf(token).kid).not.toBe(legacyId);

    const jwksRes = await app.request(`${BASE}/api/auth/jwks`);
    expect(jwksRes.status).toBe(200);
    const { keys } = (await jwksRes.json()) as { keys: { kid: string; alg: string }[] };
    expect(keys.find((k) => k.kid === legacyId)?.alg).toBe('EdDSA');
    expect(keys.find((k) => k.kid === headerOf(token).kid)?.alg).toBe('ES512');
  });

  test('one security.signer backs MCP ES512 tokens, merges grace DB JWKS, and signs federation calls', async () => {
    const harness = await testStorage();
    harnesses.push(harness);
    const ext = await memorySigner();
    const { app } = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      security: { signer: ext.signer },
      platform: {
        fetch: clientMetadataFetch,
        fetchClientMetadata: clientMetadataFetch,
        log: { error() {}, warn() {} },
      },
    });
    await setUp(new Browser(() => app));

    // Seed a legacy DB EdDSA key to confirm it stays published & verifiable alongside KMS keys.
    const legacy = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const legacyPub = await exportJWK(legacy.publicKey);
    const legacyId = 'pre-kms-eddsa';
    await harness.db.insert(schema.jwks).values({
      id: legacyId,
      publicKey: JSON.stringify(legacyPub),
      privateKey: 'unused-when-kms-active',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      alg: null,
      crv: null,
    });

    const token = await mintAccessToken(app);
    expect(headerOf(token)).toMatchObject({ alg: 'ES512', kid: ext.tokenKeyId });
    expect(ext.tokenSignCalls).toBeGreaterThanOrEqual(1);

    // `/api/auth/jwks` serves both the KMS ES512 key and the grace-period DB EdDSA key.
    const jwksRes = await app.request(`${BASE}/api/auth/jwks`);
    expect(jwksRes.status).toBe(200);
    const { keys } = (await jwksRes.json()) as { keys: { kid: string; alg: string }[] };
    expect(keys.map((k) => [k.kid, k.alg])).toEqual(
      expect.arrayContaining([
        [ext.tokenKeyId, 'ES512'],
        [legacyId, 'EdDSA'],
      ]),
    );

    // `/mcp` accepts the KMS-signed ES512 token.
    const mcpOk = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpOk.status).toBe(200);

    // `/mcp` ALSO still accepts a token signed by the legacy DB EdDSA key during grace.
    const payload = decodePart<{
      sub: string;
      azp?: string;
      client_id?: string;
    }>(token.split('.')[1]!);
    const legacyToken = await new SignJWT({
      sub: payload.sub,
      azp: payload.azp ?? CLIENT,
      scope: 'openid profile email',
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: legacyId })
      .setIssuer(`${BASE}/api/auth`)
      .setAudience(`${BASE}/mcp`)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(legacy.privateKey);
    const mcpLegacyOk = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${legacyToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(mcpLegacyOk.status).toBe(200);

    // The exact same `security.signer` also signs federation calls and publishes previous keys.
    const fed = await federationFor(
      {
        name: 'alpha',
        signingKey: b64url(crypto.getRandomValues(new Uint8Array(32))),
        apiKey: null,
        acceptsExternal: true,
        signupApproval: 'auto',
      },
      {
        serverName: 'Alpha',
        publicUrl: BASE,
        centralUrl: 'https://central.example',
        links: appLinks(BASE),
        nonces: harness.storage.system.nonces,
        fetch: async () => Response.json({ ok: true }),
        cache: undefined,
        signer: ext.signer,
      },
    );
    const handshake = (await fed.handshake()) as {
      keys: { kid: string; alg: string; public_key: string }[];
    };
    expect(handshake.keys).toHaveLength(3);
    const bodyText = JSON.stringify({ hello: true });
    const signedReq = new Request(`${BASE}/federation/v1/ping`, { method: 'POST' });
    const answerHeaders = await fed.inbound.signAnswer(
      signedReq,
      new TextEncoder().encode(bodyText),
    );
    expect(ext.federationSignCalls).toBe(1);
    const verified = await verify(
      'POST',
      `${BASE}/federation/v1/ping`,
      new Headers(answerHeaders),
      new TextEncoder().encode(bodyText),
      {
        lookup: async (_tenant, kid) => {
          const entry = handshake.keys.find((k) => k.kid === kid);
          return entry ? loadPublic(entry.public_key) : null;
        },
        remember: async () => true,
      },
    );
    expect(verified.tenant).toBe('alpha');
    expect(handshake.keys.map((k) => k.kid)).toContain(verified.kid);

    // Switching federationAlg to ML-DSA-65 signs with the ML-DSA-65 key while still publishing Ed25519 keys.
    const fedPq = await federationFor(
      {
        name: 'alpha',
        signingKey: b64url(crypto.getRandomValues(new Uint8Array(32))),
        apiKey: null,
        acceptsExternal: true,
        signupApproval: 'auto',
      },
      {
        serverName: 'Alpha',
        publicUrl: BASE,
        centralUrl: 'https://central.example',
        links: appLinks(BASE),
        nonces: harness.storage.system.nonces,
        fetch: async () => Response.json({ ok: true }),
        cache: undefined,
        signer: ext.signer,
        federationAlg: 'ML-DSA-65',
      },
    );
    const pqHeaders = await fedPq.inbound.signAnswer(signedReq, new TextEncoder().encode(bodyText));
    expect(pqHeaders['Signature-Input']).toContain(';alg="ml-dsa-65"');
    const pqVerified = await verify(
      'POST',
      `${BASE}/federation/v1/ping`,
      new Headers(pqHeaders),
      new TextEncoder().encode(bodyText),
      {
        lookup: async (_tenant, kid) => {
          const entry = handshake.keys.find((k) => k.kid === kid);
          return entry ? loadPublic(entry.public_key) : null;
        },
        remember: async () => true,
      },
    );
    expect(pqVerified.tenant).toBe('alpha');

    // `federationAlg: 'auto'` stays on Ed25519 when central only advertises Ed25519,
    // stages ML-DSA-65 in the handshake while signing Ed25519 before central syncs it,
    // and automatically switches to ML-DSA-65 once central lists the ML-DSA-65 key.
    const edEntry = handshake.keys.find((k) => k.alg === 'ed25519')!;
    const mlEntry = handshake.keys.find((k) => k.alg === 'ml-dsa-65')!;
    const autoBase = {
      name: 'alpha',
      signingKey: b64url(crypto.getRandomValues(new Uint8Array(32))),
      apiKey: null,
      acceptsExternal: true,
      signupApproval: 'auto' as const,
    };
    const autoOpts = {
      serverName: 'Alpha',
      publicUrl: BASE,
      centralUrl: 'https://central.example',
      links: appLinks(BASE),
      nonces: harness.storage.system.nonces,
      cache: undefined,
      signer: ext.signer,
      federationAlg: 'auto' as const,
    };

    const fedAutoOldCentral = await federationFor(autoBase, {
      ...autoOpts,
      fetch: async () =>
        Response.json({
          issuer: 'https://central.example',
          name: 'embassys-central',
          keys: [
            {
              kid: edEntry.kid,
              alg: 'ed25519',
              public_key: edEntry.public_key,
              not_before: '2026-01-01T00:00:00Z',
              not_after: '2027-01-01T00:00:00Z',
            },
          ],
        }),
    });
    const oldCentralHeaders = await fedAutoOldCentral.inbound.signAnswer(
      signedReq,
      new TextEncoder().encode(bodyText),
    );
    expect(oldCentralHeaders['Signature-Input']).toContain(';alg="ed25519"');

    const fedAutoStaged = await federationFor(autoBase, {
      ...autoOpts,
      fetch: async (input) => {
        const href = input instanceof Request ? input.url : String(input);
        if (href.endsWith('/.well-known/embassys-central')) {
          return Response.json({
            issuer: 'https://central.example',
            name: 'embassys-central',
            keys: [
              {
                kid: mlEntry.kid,
                alg: 'ml-dsa-65',
                public_key: mlEntry.public_key,
                not_before: '2026-01-01T00:00:00Z',
                not_after: '2027-01-01T00:00:00Z',
              },
            ],
          });
        }
        return Response.json({
          name: 'alpha',
          display_name: 'Alpha',
          public_url: BASE,
          status: 'active',
          keys: [{ kid: edEntry.kid, alg: 'ed25519', public_key: edEntry.public_key }],
        });
      },
    });
    const stagedHeaders = await fedAutoStaged.inbound.signAnswer(
      signedReq,
      new TextEncoder().encode(bodyText),
    );
    expect(stagedHeaders['Signature-Input']).toContain(';alg="ed25519"');
    const stagedHandshake = (await fedAutoStaged.handshake()) as { keys: { alg: string }[] };
    expect(stagedHandshake.keys.some((k) => k.alg === 'ml-dsa-65')).toBe(true);

    const fedAutoSynced = await federationFor(autoBase, {
      ...autoOpts,
      fetch: async (input) => {
        const href = input instanceof Request ? input.url : String(input);
        if (href.endsWith('/.well-known/embassys-central')) {
          return Response.json({
            issuer: 'https://central.example',
            name: 'embassys-central',
            keys: [
              {
                kid: mlEntry.kid,
                alg: 'ml-dsa-65',
                public_key: mlEntry.public_key,
                not_before: '2026-01-01T00:00:00Z',
                not_after: '2027-01-01T00:00:00Z',
              },
            ],
          });
        }
        return Response.json({
          name: 'alpha',
          display_name: 'Alpha',
          public_url: BASE,
          status: 'active',
          keys: [
            { kid: edEntry.kid, alg: 'ed25519', public_key: edEntry.public_key },
            { kid: mlEntry.kid, alg: 'ml-dsa-65', public_key: mlEntry.public_key },
          ],
        });
      },
    });
    const syncedHeaders = await fedAutoSynced.inbound.signAnswer(
      signedReq,
      new TextEncoder().encode(bodyText),
    );
    expect(syncedHeaders['Signature-Input']).toContain(';alg="ml-dsa-65"');

    // Handover from a pre-KMS database-sealed federation key (`entry.signingKey`):
    // when central still lists only the legacy DB key, keep signing with it while
    // advertising the new KMS key(s) in the handshake and signalling `onTransitional`
    // so `sync()` registers the KMS keys with zero 401s and rebuilds once synced.
    const legacyFed = await loadPrivate(autoBase.signingKey);
    let transitionalFired = 0;
    const fedLegacyHandover = await federationFor(autoBase, {
      ...autoOpts,
      onTransitional: () => {
        transitionalFired += 1;
      },
      fetch: async (input) => {
        const href = input instanceof Request ? input.url : String(input);
        if (href.endsWith('/.well-known/embassys-central')) {
          return Response.json({
            issuer: 'https://central.example',
            name: 'embassys-central',
            keys: [
              {
                kid: edEntry.kid,
                alg: 'ed25519',
                public_key: edEntry.public_key,
                not_before: '2026-01-01T00:00:00Z',
                not_after: '2027-01-01T00:00:00Z',
              },
            ],
          });
        }
        return Response.json({
          name: 'alpha',
          display_name: 'Alpha',
          public_url: BASE,
          status: 'active',
          keys: [{ kid: legacyFed.kid, alg: 'ed25519', public_key: legacyFed.publicKey }],
        });
      },
    });
    expect(transitionalFired).toBe(1);
    const handoverHandshake = (await fedLegacyHandover.handshake()) as {
      keys: { kid: string; alg: string }[];
    };
    expect(handoverHandshake.keys.map((k) => k.kid)).toEqual(
      expect.arrayContaining([legacyFed.kid, edEntry.kid]),
    );
    const handoverHeaders = await fedLegacyHandover.inbound.signAnswer(
      signedReq,
      new TextEncoder().encode(bodyText),
    );
    expect(handoverHeaders['Signature-Input']).toContain(`;keyid="alpha#${legacyFed.kid}"`);
  });

  test('security.tokenAlg = ML-DSA-65 signs OAuth access tokens with ML-DSA-65 while keeping ID tokens on ES512 and verifying both', async () => {
    const harness = await testStorage();
    harnesses.push(harness);
    const ext = await memorySigner();
    const { app } = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      security: { signer: ext.signer, tokenAlg: 'ML-DSA-65' },
      platform: {
        fetch: clientMetadataFetch,
        fetchClientMetadata: clientMetadataFetch,
        log: { error() {}, warn() {} },
      },
    });
    await setUp(new Browser(() => app));

    const issued = await mintTokens(app);
    expect(headerOf(issued.access_token)).toMatchObject({
      alg: 'ML-DSA-65',
      kid: ext.tokenMlKeyId,
      typ: 'at+jwt',
    });
    expect(issued.id_token).toBeTruthy();
    expect(headerOf(issued.id_token!)).toMatchObject({
      alg: 'ES512',
      kid: ext.tokenKeyId,
    });

    // Public `/api/auth/jwks` serves ML-DSA-65 (`kty: AKP`) and ES512 without forcing a refresh.
    const refreshesBeforeJwks = ext.tokenKeyRefreshes;
    const jwksRes = await app.request(`${BASE}/api/auth/jwks`);
    expect(jwksRes.status).toBe(200);
    expect(ext.tokenKeyRefreshes).toBe(refreshesBeforeJwks);
    const { keys } = (await jwksRes.json()) as {
      keys: { kid: string; alg: string; kty: string }[];
    };
    expect(keys.find((k) => k.kid === ext.tokenMlKeyId)).toMatchObject({
      alg: 'ML-DSA-65',
      kty: 'AKP',
    });
    expect(keys.find((k) => k.kid === ext.tokenKeyId)).toMatchObject({
      alg: 'ES512',
      kty: 'EC',
    });

    // `/mcp` verifies the ML-DSA-65 access token and passes `refresh: true` on JWKS fetch.
    const mcpMl = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issued.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpMl.status).toBe(200);
    expect(ext.tokenKeyRefreshes).toBeGreaterThan(refreshesBeforeJwks);

    // Existing ES512 access tokens issued before switching to ML-DSA-65 still verify cleanly.
    const { app: es512App } = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      security: { signer: ext.signer, tokenAlg: 'ES512' },
      platform: {
        fetch: clientMetadataFetch,
        fetchClientMetadata: clientMetadataFetch,
        log: { error() {}, warn() {} },
      },
    });
    const es512Token = await mintAccessToken(es512App);
    expect(headerOf(es512Token)).toMatchObject({ alg: 'ES512', kid: ext.tokenKeyId });
    const mcpEs = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${es512Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(mcpEs.status).toBe(200);
  });
});

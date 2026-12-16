/**
 * An assistant whose metadata document prefers `private_key_jwt` but also
 * lists `none` may exchange its code, or refresh, without client credentials,
 * as a public client with PKCE; one whose document does not list `none` may
 * not, and a signed client assertion keeps working.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const ISSUER = `${BASE}/api/auth`;
const MCP = `${BASE}/mcp`;
const ORIGIN = 'https://assistant.example';
const BOTH = `${ORIGIN}/oauth/both/client.json`;
const SIGNED_ONLY = `${ORIGIN}/oauth/signed/client.json`;
const JWKS = `${ORIGIN}/oauth/jwks.json`;
const CALLBACK = `${ORIGIN}/callback`;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

function document(clientId: string, methods: string[]) {
  return {
    client_id: clientId,
    client_name: 'Example Assistant',
    redirect_uris: [CALLBACK],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: methods,
    token_endpoint_auth_signing_alg: 'RS256',
    jwks_uri: JWKS,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
}

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input).href;
  if (url === BOTH) return Response.json(document(BOTH, ['none', 'private_key_jwt']));
  if (url === SIGNED_ONLY) return Response.json(document(SIGNED_ONLY, ['private_key_jwt']));
  if (url === JWKS) return Response.json({ keys: [publicJwk] });
  return new Response('unexpected', { status: 599 });
}

const owner = new Browser(() => app);

/** Runs the sign-in up to the code: the code and its verifier. */
async function code(clientId: string): Promise<{ code: string; verifier: string }> {
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: MCP,
  });
  const start = await owner.request(`/api/auth/oauth2/authorize?${params}`);
  expect(start.status).toBe(302);
  let back = new URL(start.headers.get('location')!, BASE);
  if (back.pathname === '/app/consent') {
    const decision = await owner.json('/api/auth/oauth2/consent', {
      accept: true,
      oauth_query: back.search.slice(1),
    });
    expect(decision.status, await decision.clone().text()).toBe(200);
    back = new URL(((await decision.json()) as { url: string }).url);
  }
  expect(back.origin + back.pathname).toBe(CALLBACK);
  return { code: back.searchParams.get('code')!, verifier };
}

async function token(fields: Record<string, string>): Promise<Response> {
  return await app.request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ resource: MCP, ...fields }),
  });
}

function exchange(clientId: string, issued: { code: string; verifier: string }, extra = {}) {
  return token({
    grant_type: 'authorization_code',
    code: issued.code,
    redirect_uri: CALLBACK,
    client_id: clientId,
    code_verifier: issued.verifier,
    ...extra,
  });
}

function assertion(clientId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(`${ISSUER}/oauth2/token`)
    .setIssuedAt()
    .setExpirationTime('2m')
    .setJti(randomToken())
    .sign(privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: outbound },
  }));
  await setUp(owner);
});
afterAll(() => harness.close());

describe('an assistant that prefers private_key_jwt', () => {
  test('may exchange and refresh without credentials when its document lists none', async () => {
    const issued = await exchange(BOTH, await code(BOTH));
    expect(issued.status, await issued.clone().text()).toBe(200);
    const tokens = (await issued.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toBeTruthy();

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: BOTH,
    });
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
  });

  test('still needs the code verifier then', async () => {
    const issued = await code(BOTH);
    const wrong = await exchange(BOTH, { ...issued, verifier: randomToken(48) });
    expect(wrong.status).toBe(400);
  });

  test('may still sign its requests', async () => {
    const issued = await exchange(BOTH, await code(BOTH), {
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await assertion(BOTH),
    });
    expect(issued.status, await issued.clone().text()).toBe(200);
  });

  test('must sign when its document does not list none', async () => {
    const refused = await exchange(SIGNED_ONLY, await code(SIGNED_ONLY));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'invalid_client' });

    const signed = await exchange(SIGNED_ONLY, await code(SIGNED_ONLY), {
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await assertion(SIGNED_ONLY),
    });
    expect(signed.status, await signed.clone().text()).toBe(200);
  });
});

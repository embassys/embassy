/**
 * Connecting to central from the admin page (D165): Connect sends the admin to
 * central's portal with a state only this server opens, and central's code
 * comes back to be traded, with the verifier only this server holds, for an
 * API key, with which the server registers as with a pasted one.
 */
import { CENTRAL_KEYS_PATH, CENTRAL_NAME } from '@embassys/central';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const CENTRAL = 'https://central.test';
const API_KEY = 'emb_live_connected_key';
let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const listed = new Map<string, Record<string, unknown>>();
/** The codes central handed out on Allow, with what they were allowed for. */
const codes = new Map<string, { challenge: string; name: string; address: string }>();
/** What central's token endpoint answers instead, when set. */
let tokenAnswer: Response | null = null;

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Central's side: the token endpoint, and registering with the key it gave. */
async function central(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === CENTRAL_KEYS_PATH)
    return Response.json({ issuer: CENTRAL, name: CENTRAL_NAME, keys: [] });
  if (url.pathname === '/v1/connect/token') {
    if (tokenAnswer) return tokenAnswer;
    const body = (await request.json()) as { code: string; code_verifier: string };
    const granted = codes.get(body.code);
    codes.delete(body.code);
    if (!granted || (await s256(body.code_verifier)) !== granted.challenge)
      return Response.json({ error: 'code_invalid' }, { status: 400 });
    return Response.json({
      api_key: API_KEY,
      name: granted.name,
      public_url: granted.address,
      account: 'owner@example.com',
    });
  }
  if (url.pathname.startsWith('/v1/tenants')) {
    if (request.method === 'GET') {
      const entry = listed.get(url.pathname.split('/').at(-1)!);
      return entry
        ? Response.json(entry)
        : Response.json({ error: 'tenant_not_found' }, { status: 404 });
    }
    if (request.headers.get('authorization') !== `Bearer ${API_KEY}`)
      return Response.json({ error: 'api_key_invalid' }, { status: 401 });
    const body = (await request.json()) as Record<string, string>;
    const entry = { name: body.name, public_url: body.public_url, status: 'active', keys: {} };
    listed.set(body.name!, entry);
    return Response.json(entry, { status: 201 });
  }
  return new Response('unexpected', { status: 599 });
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET, CENTRAL_URL: CENTRAL }),
    storage: harness.storage,
    platform: {
      fetch: async (input, init) => central(new Request(input, init)),
      http2Fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      clientIp: () => 'client',
    },
  }));
});
afterAll(() => harness.close());

const admin = new Browser(() => app);

/** Presses Connect: where the browser goes, read as central reads it. */
async function connect(name: string) {
  const answer = await admin.json('/v1/admin/federation/connect', { name });
  expect(answer.status, await answer.clone().text()).toBe(200);
  const go = new URL(((await answer.json()) as { go: string }).go);
  expect(go.origin + go.pathname).toBe(`${CENTRAL}/portal/connect`);
  return {
    name: go.searchParams.get('name')!,
    address: go.searchParams.get('address')!,
    redirectUri: go.searchParams.get('redirect_uri')!,
    state: go.searchParams.get('state')!,
    challenge: go.searchParams.get('code_challenge')!,
    method: go.searchParams.get('code_challenge_method'),
  };
}

/** The owner presses Allow on central, which keeps a code for the server. */
function allow(ask: Awaited<ReturnType<typeof connect>>, code = `code-${codes.size + 1}`) {
  codes.set(code, { challenge: ask.challenge, name: ask.name, address: ask.address });
  return code;
}

describe('connecting to central', () => {
  test('Connect goes to central with this server, a return to its admin page and a challenge', async () => {
    await setUp(admin);
    const ask = await connect('Family');
    expect(ask).toMatchObject({
      name: 'family',
      address: BASE,
      redirectUri: `${BASE}/app/admin/server`,
      method: 'S256',
    });
    expect(ask.state).toMatch(/^[A-Za-z0-9._~-]{16,512}$/);
    expect(ask.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Nothing is saved until central's code comes back.
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({ federation: null });
  });

  test('a name the federation doesn’t allow is refused here first', async () => {
    const refused = await admin.json('/v1/admin/federation/connect', { name: '-no' });
    expect(refused.status).toBe(400);
  });

  test('Cancel on central comes back as a message', async () => {
    const ask = await connect('family');
    const back = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      error: 'access_denied',
    });
    expect(back.status).toBe(409);
    expect(await back.json()).toMatchObject({
      message: 'Not connected: you cancelled on Embassys.',
    });
    const taken = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      error: 'name_taken',
    });
    expect(((await taken.json()) as { message: string }).message).toContain(
      'Another Embassys account already has family',
    );
  });

  test('a state this server didn’t seal is refused', async () => {
    const ask = await connect('family');
    const forged = await admin.json('/v1/admin/federation/connect/finish', {
      state: `${ask.state.slice(0, -4)}AAAA`,
      code: allow(ask),
    });
    expect(forged.status).toBe(400);
    const strange = await admin.json('/v1/admin/federation/connect/finish', {
      state: 'not-a-state',
      code: 'x',
    });
    expect(strange.status).toBe(400);
  });

  test('a code for another server, or one central refuses, connects nothing', async () => {
    const ask = await connect('family');
    // Allowed for another name: this server doesn't take its key.
    const elsewhere = allow({ ...ask, name: 'other' });
    const mismatch = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code: elsewhere,
    });
    expect(mismatch.status).toBe(409);
    const refused = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code: 'never-issued',
    });
    expect(refused.status).toBe(409);
    tokenAnswer = Response.json({ error: 'code_expired' }, { status: 400 });
    const late = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code: allow(ask),
    });
    tokenAnswer = null;
    expect(await late.json()).toMatchObject({
      message: 'That took too long. Press Connect to Embassys again.',
    });
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({ federation: null });
  });

  test('Allow brings back a code, traded for a key that registers this server', async () => {
    const ask = await connect('family');
    const done = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code: allow(ask),
    });
    expect(done.status, await done.clone().text()).toBe(200);
    expect(await done.json()).toEqual({ notice: 'This server is family on Embassys.' });
    expect(listed.get('family')).toMatchObject({ public_url: BASE });
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({
      federation: 'family',
      federationKey: true,
      listed: 'active',
    });
    // The key is kept sealed, never as it is.
    expect(await harness.storage.system.settings.get('settings')).not.toContain(API_KEY);
  });

  test('a code is traded once', async () => {
    const ask = await connect('family');
    const code = allow(ask);
    const first = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code,
    });
    expect(first.status).toBe(200);
    const again = await admin.json('/v1/admin/federation/connect/finish', {
      state: ask.state,
      code,
    });
    expect(again.status).toBe(409);
  });

  test('only an admin may connect', async () => {
    const stranger = new Browser(() => app);
    const refused = await stranger.json('/v1/admin/federation/connect', { name: 'family' });
    expect(refused.status).toBeGreaterThanOrEqual(401);
    expect(refused.status).toBeLessThan(404);
  });
});

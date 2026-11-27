/**
 * Registering with central from the admin page (D49), and what central's
 * tenant portal does on this server with calls central signs as
 * `embassys-central`: the list of people, approving them, and the old push of
 * Public or Private and sign-up approval, which the admin page sets now (D162).
 */
import {
  CENTRAL_KEYS_PATH,
  CENTRAL_NAME,
  generatePrivateText,
  loadPrivate,
  sign,
  type SigningKey,
} from '@embassys/central';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, phoneSession, SECRET, setUp } from './helpers.ts';

const CENTRAL = 'https://central.test';
const API_KEY = 'emb_live_test';
let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let centralKey: SigningKey;
/** Central's directory, as far as these tests need it. */
const listed = new Map<string, Record<string, unknown>>();
/** Whether central approves a newly registered server at once. */
let autoApprove = false;

/** Central's side of `POST /v1/tenants`, `PATCH /v1/tenants/{name}` and `GET /v1/tenants/{name}`. */
async function directory(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET') {
    const entry = listed.get(decodeURIComponent(path.split('/').at(-1)!));
    return entry
      ? Response.json(entry)
      : Response.json({ error: 'tenant_not_found' }, { status: 404 });
  }
  if (request.headers.get('authorization') !== `Bearer ${API_KEY}`)
    return Response.json({ error: 'api_key_invalid' }, { status: 401 });
  const body = (await request.json()) as Record<string, string>;
  const name = request.method === 'POST' ? body.name! : decodeURIComponent(path.split('/').at(-1)!);
  if (request.method === 'POST' && listed.has(name))
    return Response.json({ error: 'name_taken' }, { status: 409 });
  // Central keeps the reserved names; the server asks it rather than refusing any itself.
  if (request.method === 'POST' && name === 'central')
    return Response.json({ error: 'name_reserved' }, { status: 409 });
  // Central reads the handshake at the address it was given.
  const handshake = await app.request(`${body.public_url}/.well-known/embassys-tenant`);
  if (handshake.status !== 200)
    return Response.json({ error: 'handshake_unreachable' }, { status: 400 });
  const stated = (await handshake.json()) as Record<string, unknown>;
  if (stated.name !== name)
    return Response.json({ error: 'handshake_name_mismatch' }, { status: 400 });
  // Central checks a re-read's signature against the keys it has for the name.
  if (
    request.method === 'PATCH' &&
    JSON.stringify(listed.get(name)?.keys) !== JSON.stringify(stated.keys)
  )
    return Response.json({ error: 'unknown_key' }, { status: 401 });
  const entry = {
    name,
    display_name: stated.display_name,
    public_url: stated.public_url,
    status:
      request.method === 'POST' ? (autoApprove ? 'active' : 'pending') : listed.get(name)!.status,
    accepts_external: stated.accepts_external,
    keys: stated.keys,
  };
  listed.set(name, entry);
  return Response.json(entry, { status: request.method === 'POST' ? 201 : 200 });
}

beforeAll(async () => {
  harness = await testStorage();
  centralKey = await loadPrivate(await generatePrivateText());
  const now = Date.now();
  const keys = {
    issuer: CENTRAL,
    name: CENTRAL_NAME,
    keys: [
      {
        kid: centralKey.kid,
        alg: 'ed25519',
        public_key: centralKey.publicKey,
        status: 'current',
        not_before: new Date(now - 86_400_000).toISOString(),
        not_after: new Date(now + 86_400_000).toISOString(),
      },
    ],
  };
  // Apple's key, made for these tests: phones register only where the server can push (D143).
  const apple = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
  ])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', apple.privateKey));
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({
      EMBASSY_SECRET: SECRET,
      CENTRAL_URL: CENTRAL,
      EMBASSY_APNS_TEAM_ID: 'TEAM123456',
      EMBASSY_APNS_KEY_ID: 'KEY1234567',
      EMBASSY_APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
    }),
    storage: harness.storage,
    platform: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url === CENTRAL + CENTRAL_KEYS_PATH) return Response.json(keys);
        if (request.url.startsWith(`${CENTRAL}/v1/tenants`)) return directory(request);
        if (request.url === `${CENTRAL}/v1/email/send`) {
          mailed.push((await request.json()) as Record<string, unknown>);
          return Response.json({ id: 'm', status: 'queued' });
        }
        return new Response('unexpected', { status: 599 });
      },
      http2Fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      clientIp: () => 'client',
    },
  }));
});
afterAll(() => harness.close());

/** What the server asked central to email. */
const mailed: Record<string, unknown>[] = [];

async function adminId() {
  return idOf('user', ((await (await admin.request('/v1/me')).json()) as { id: string }).id);
}

const admin = new Browser(() => app);

/** A call as central makes it, signed with `key` as `signer`. */
async function fromCentral(
  method: string,
  path: string,
  body?: unknown,
  { key = centralKey, signer = CENTRAL_NAME }: { key?: SigningKey; signer?: string } = {},
): Promise<Response> {
  const url = BASE + path;
  const bytes = new TextEncoder().encode(body === undefined ? '' : JSON.stringify(body));
  const headers = await sign(method, url, bytes, { key, tenant: signer });
  return app.request(url, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: bytes }),
  });
}

async function join(email: string): Promise<Browser> {
  const page = await admin.json('/v1/admin/invites', { email, role: 'member' });
  const token = new URL(await linkOf(page)).pathname.split('/').at(-1)!;
  const person = new Browser(() => app);
  const accepted = await person.json('/v1/invites/accept', {
    token,
    name: email.split('@')[0],
    password: 'member-password-1',
  });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  return person;
}

interface Listed {
  id: string;
  username: string | null;
  created_at: string;
  status: string;
}

async function people(): Promise<Listed[]> {
  const answer = await fromCentral('GET', '/federation/v1/admin/users');
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { users: Listed[] }).users;
}

describe('registering with central', () => {
  test('needs the API key from the portal', async () => {
    await setUp(admin);
    const refused = await admin.json('/v1/admin/federation', { name: 'family' });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      message: 'Paste the API key from the Embassys portal.',
    });
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({
      federation: null,
      federationKey: false,
      listed: null,
    });
  });

  test('says what central refuses, keeping the name and key to try again', async () => {
    const refused = await admin.json('/v1/admin/federation', {
      name: 'family',
      apiKey: 'emb_live_wrong',
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      message: 'Embassys doesn’t accept that API key. Copy it again from the portal.',
    });
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({
      federation: 'family',
      federationKey: true,
      listed: 'unlisted',
    });
    expect(await harness.storage.system.settings.get('settings')).not.toContain('emb_live_wrong');
  });

  test('leaves reserving names to central, and says when it refuses one', async () => {
    const refused = await admin.json('/v1/admin/federation', { name: 'central', apiKey: API_KEY });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      message: 'Embassys doesn’t allow central as a name.',
    });
  });

  test('registers this server, which waits for Embassys to approve it', async () => {
    const saved = await admin.json('/v1/admin/federation', { name: 'family', apiKey: API_KEY });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toEqual({
      notice: 'This server is family on Embassys, waiting for Embassys to approve it.',
    });
    expect(listed.get('family')).toMatchObject({ public_url: BASE, accepts_external: false });
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({
      federation: 'family',
      federationKey: true,
      listed: 'pending',
    });
  });

  test('registering again has central read it again, with the saved key', async () => {
    listed.get('family')!.status = 'active';
    const again = await admin.json('/v1/admin/federation', { name: 'family', apiKey: '' });
    expect(await again.json()).toEqual({ notice: 'This server is family on Embassys.' });
  });

  test('a name another server has is refused', async () => {
    listed.set('taken', {
      ...listed.get('family')!,
      name: 'taken',
      public_url: 'https://other.example',
    });
    const refused = await admin.json('/v1/admin/federation', { name: 'taken', apiKey: API_KEY });
    expect(await refused.json()).toMatchObject({
      message: 'Another server already uses taken on Embassys.',
    });
    // Back to the registered name, and its own key.
    autoApprove = true;
    listed.delete('family');
    const back = await admin.json('/v1/admin/federation', { name: 'family', apiKey: API_KEY });
    expect(await back.json()).toEqual({ notice: 'This server is family on Embassys.' });
  });
});

describe('push devices', () => {
  // A P-256 public key and auth secret as the Embassys apps send them, base64url.
  async function deviceKeys() {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const b64url = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    return {
      public_key: b64url(raw),
      auth_secret: b64url(crypto.getRandomValues(new Uint8Array(16))),
    };
  }

  test('a phone registers its own token here, and signing out removes it', async () => {
    const token = await phoneSession(() => app, ADMIN.email, ADMIN.password);
    const phone = (path: string, init: RequestInit = {}) =>
      app.request(`${BASE}${path}`, {
        ...init,
        headers: { 'x-envoy-mobile-session': token, 'content-type': 'application/json' },
      });
    const device = {
      platform: 'apns',
      app_id: 'ai.embassys.app',
      environment: 'production',
      token: 'AB'.repeat(32),
      ...(await deviceKeys()),
    };
    // A browser's session cannot register a phone.
    expect((await admin.json('/v1/push-devices', device)).status).toBe(403);
    const registered = await phone('/v1/push-devices', {
      method: 'POST',
      body: JSON.stringify(device),
    });
    expect(registered.status, await registered.clone().text()).toBe(200);
    const { id, groups } = (await registered.json()) as { id: string; groups: string[] };
    expect(groups).toEqual(['needs_you', 'updates']);
    // This server keeps Apple's token itself, folded to lower case; central is not called (D143).
    const me = idOf('user', ((await (await admin.request('/v1/me')).json()) as { id: string }).id);
    expect((await harness.storage.system.pushDevices.list(me)).map((d) => d.token)).toEqual([
      'ab'.repeat(32),
    ]);
    const again = await phone('/v1/push-devices', {
      method: 'POST',
      body: JSON.stringify({ ...device, groups: ['needs_you'] }),
    });
    expect(await again.json()).toEqual({ id, groups: ['needs_you'] });
    for (const [change, reason] of [
      [{ token: `${'a'.repeat(40)}:x` }, 'invalid_device_token'],
      [{ app_id: 'com.example' }, 'unknown_app'],
      [{ public_key: 'AAAA' }, 'invalid_device_key'],
      [{ auth_secret: '!' }, 'invalid_device_key'],
    ] as const) {
      const refused = await phone('/v1/push-devices', {
        method: 'POST',
        body: JSON.stringify({ ...device, ...change }),
      });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ reason });
    }
    expect(
      (await phone(`/v1/push-devices/${crypto.randomUUID()}`, { method: 'DELETE' })).status,
    ).toBe(404);
    // Signing out removes it.
    expect((await phone('/auth/mobile/logout', { method: 'POST' })).status).toBe(200);
    expect(await harness.storage.system.pushDevices.list(me)).toEqual([]);
    expect((await admin.request(`/v1/push-devices/${id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('calls from central', () => {
  test('are refused while the server has not joined the federation', async () => {
    await admin.json('/v1/admin/federation/delete', {});
    const answer = await fromCentral('GET', '/federation/v1/admin/users');
    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({ reason: 'not_federated' });
    listed.delete('family');
    const joined = await admin.json('/v1/admin/federation', { name: 'family', apiKey: API_KEY });
    expect(joined.status).toBe(200);
  });

  test('need central’s signature, once', async () => {
    const unsigned = await app.request(`${BASE}/federation/v1/admin/users`);
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toMatchObject({ reason: 'signature_missing' });
    const other = await loadPrivate(await generatePrivateText());
    const asTenant = await fromCentral('GET', '/federation/v1/admin/users', undefined, {
      key: other,
      signer: 'acme',
    });
    expect(await asTenant.json()).toMatchObject({ reason: 'not_central' });
    const stranger = await fromCentral('GET', '/federation/v1/admin/users', undefined, {
      key: other,
    });
    expect(await stranger.json()).toMatchObject({ reason: 'unknown_key' });
    // The same signed call twice is a replay.
    const url = `${BASE}/federation/v1/admin/users`;
    const headers = await sign('GET', url, new Uint8Array(), {
      key: centralKey,
      tenant: CENTRAL_NAME,
    });
    expect((await app.request(url, { headers })).status).toBe(200);
    const again = await app.request(url, { headers });
    expect(await again.json()).toMatchObject({ reason: 'signature_replayed' });
  });

  test('the admin chooses Public and approving each new person, and central reads Public (D162)', async () => {
    const opened = await admin.json('/v1/admin/federation/public/on', {});
    expect(await opened.json()).toEqual({
      notice: 'People on other servers can send requests to people here.',
    });
    const held = await admin.json('/v1/admin/federation/approval/on', {});
    expect(await held.json()).toEqual({ notice: 'New people wait until an admin approves them.' });
    expect(
      ((await (await admin.request('/v1/admin')).json()) as Record<string, unknown>)
        .federationSettings,
    ).toEqual({ acceptsExternal: true, signupApproval: 'manual' });
    // Public: people on other servers may ask people here, and central re-read it.
    const handshake = await app.request(`${BASE}/.well-known/embassys-tenant`);
    expect(await handshake.json()).toMatchObject({ accepts_external: true });
    expect(listed.get('family')).toMatchObject({ accepts_external: true });
    // An invited person's account is made, and waits for the owner.
    const person = await join('invited@example.com');
    const refused = await person.signIn('invited@example.com', 'member-password-1');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'account_pending_approval' });
    // Nor from a phone.
    await expect(
      phoneSession(() => app, 'invited@example.com', 'member-password-1'),
    ).rejects.toThrow();
  });

  test('central’s old push changes nothing and tells nobody (D162)', async () => {
    const bad = await fromCentral('PUT', '/federation/v1/admin/settings', {
      accepts_external: true,
      signup_approval: 'sometimes',
    });
    expect(bad.status).toBe(422);
    const pushed = await fromCentral('PUT', '/federation/v1/admin/settings', {
      accepts_external: false,
      signup_approval: 'auto',
    });
    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toEqual({ accepts_external: true, signup_approval: 'manual' });
    const handshake = await app.request(`${BASE}/.well-known/embassys-tenant`);
    expect(await handshake.json()).toMatchObject({ accepts_external: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      await harness.storage.system.notifications.waiting(['server_settings_changed'], 10),
    ).toEqual([]);
    expect(mailed.filter((m) => m.template === 'settings_changed')).toEqual([]);
  });

  test('lists the people here with where they stand, a page at a time', async () => {
    const listed = await people();
    expect(listed.map((p) => [p.username, p.status])).toEqual([
      ['admin', 'active'],
      ['invited', 'pending'],
    ]);
    expect(Object.keys(listed[0]!).sort()).toEqual(['created_at', 'id', 'status', 'username']);
    const answer = await fromCentral('GET', '/federation/v1/admin/users');
    expect(await answer.json()).toMatchObject({ next_cursor: null });
  });

  test('approving lets someone waiting in; declining keeps them out until approved', async () => {
    const decide = (id: string, decision: 'approve' | 'decline') =>
      fromCentral('POST', `/federation/v1/admin/users/${id}/${decision}`, {});
    const invited = (await people()).find((p) => p.username === 'invited')!;
    const approved = await decide(invited.id, 'approve');
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({ id: invited.id, status: 'active' });
    const person = new Browser(() => app);
    expect((await person.signIn('invited@example.com', 'member-password-1')).status).toBe(200);
    // Someone already in waits for nothing.
    for (const decision of ['approve', 'decline'] as const) {
      const again = await decide(invited.id, decision);
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ reason: 'user_not_pending' });
    }

    const second = await join('second@example.com');
    const id = (await people()).find((p) => p.username === 'second')!.id;
    expect(await (await decide(id, 'decline')).json()).toEqual({ id, status: 'suspended' });
    expect((await people()).find((p) => p.id === id)!.status).toBe('suspended');
    const declined = await second.signIn('second@example.com', 'member-password-1');
    expect(declined.status).toBe(403);
    expect(await declined.json()).toMatchObject({ code: 'account_declined' });
    expect((await decide(id, 'decline')).status).toBe(409);
    // The owner may change their mind.
    expect((await decide(id, 'approve')).status).toBe(200);
    expect((await second.signIn('second@example.com', 'member-password-1')).status).toBe(200);

    const unknown = await decide(crypto.randomUUID(), 'approve');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ reason: 'user_not_found' });
  });

  test('the admin approves or declines someone waiting under People (D162)', async () => {
    const waiting = await join('waiting@example.com');
    const id = (await people()).find((p) => p.username === 'waiting')!.id;
    const shown = (await (await admin.request('/v1/admin')).json()) as {
      people: { id: string; approval: string | null }[];
    };
    expect(shown.people.find((p) => p.id === id)).toMatchObject({ approval: 'pending' });
    const declined = await admin.json(`/v1/admin/people/${id}/decline`, {});
    expect(await declined.json()).toEqual({ notice: 'waiting@example.com was declined.' });
    expect((await admin.json(`/v1/admin/people/${id}/decline`, {})).status).toBe(409);
    const approved = await admin.json(`/v1/admin/people/${id}/approve`, {});
    expect(await approved.json()).toEqual({ notice: 'waiting@example.com can sign in now.' });
    expect((await waiting.signIn('waiting@example.com', 'member-password-1')).status).toBe(200);
    expect((await admin.json(`/v1/admin/people/${id}/approve`, {})).status).toBe(409);
  });

  test('back to approving automatically, new people get straight in', async () => {
    const saved = await admin.json('/v1/admin/federation/approval/off', {});
    expect(saved.status).toBe(200);
    const person = await join('third@example.com');
    expect((await person.signIn('third@example.com', 'member-password-1')).status).toBe(200);
  });

  test('Private: central reads it too (D162)', async () => {
    await admin.json('/v1/admin/federation/public/off', {});
    expect(listed.get('family')).toMatchObject({ accepts_external: false });
    const handshake = await app.request(`${BASE}/.well-known/embassys-tenant`);
    expect(await handshake.json()).toMatchObject({ accepts_external: false });
    await admin.json('/v1/admin/federation/public/on', {});
    expect(listed.get('family')).toMatchObject({ accepts_external: true });
  });

  test('the admin’s Home shows each change until they dismiss it (D161)', async () => {
    // Recorded before central's push stopped changing anything (D162).
    const userId = await adminId();
    for (const [at, payload] of [
      [1, { accepts_external: true, signup_approval: 'manual' }],
      [2, { signup_approval: 'auto' }],
    ] as const)
      await harness.storage.system.notifications.record(
        {
          userId,
          kind: 'server_settings_changed',
          subjectType: 'server_settings',
          subjectId: `settings:${at}`,
          aboutId: null,
          payload,
        },
        new Date(Date.now() - 1000 + at),
      );
    const read = async () =>
      (
        (await (await admin.request('/v1/admin/notices')).json()) as {
          notices: { id: string; text: string }[];
        }
      ).notices;
    const [newest, older] = await read();
    expect(newest!.text).toBe(
      'This server was changed from the Embassys portal: new people join without approval. If nobody here did this, tell Embassys.',
    );
    expect(older).toBeDefined();
    const dismissed = await admin.json(`/v1/admin/notices/${newest!.id}/dismiss`, {});
    expect(await dismissed.json()).toEqual({ notice: 'Dismissed.' });
    expect((await read()).map((n) => n.id)).toEqual([older!.id]);
    expect((await admin.json(`/v1/admin/notices/${newest!.id}/dismiss`, {})).status).toBe(404);
    // Not someone else's, and not for people who aren't admins.
    const member = await join('fourth@example.com');
    await member.signIn('fourth@example.com', 'member-password-1');
    expect((await member.request('/v1/admin/notices')).status).toBe(403);
  });
});

describe('moving the server', () => {
  test('has central read it at its new address', async () => {
    const moved = await admin.json('/v1/admin/server', {
      serverName: 'Family',
      publicUrl: 'https://moved.example',
    });
    expect(await moved.json()).toEqual({
      notice: 'Server settings saved.',
      address: 'https://moved.example',
    });
    expect(listed.get('family')).toMatchObject({ public_url: 'https://moved.example' });
  });
});

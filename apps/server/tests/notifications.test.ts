/**
 * Push to the phone apps (D59): a request,
 * its answer, a clear once it stops waiting and a silent ask of the phone,
 * each sealed to one phone and sent through central's relay, which alone holds
 * the Apple and Google keys (D145). And the request email from the same news.
 */
import { idOf } from '@embassys/storage';
import {
  CENTRAL_KEYS_PATH,
  CENTRAL_NAME,
  generatePrivateText,
  loadPrivate,
} from '@embassys/central';
import { b64url, fromB64url, openPush } from '@embassys/core';
import {
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  makeSecret,
  rootOf,
  sealTo,
  vouch,
} from '@embassys/keys';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv, type Embassy } from '../src/index.ts';
import { pushText, wording } from '../src/notifications.ts';
import {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  phoneSession,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';

const CENTRAL = 'https://central.test';
const API_KEY = 'emb_live_test';
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const INSTALL = '3f1e8c52-7a43-4c4b-9a8e-2f6a0d7b1c90';
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let token: string;

/** What central's relay was asked to send, by the device's token: the push as the server sealed it. */
const sent: {
  token: string;
  handle: string;
  message: { sealed: string; action: string; level: string; fallback: string };
}[] = [];
/** The relay's devices: each handle and the token it stands for, and the handles it calls dead. */
const relayed = new Map<string, string>();
const dead = new Set<string>();
const forgotten: string[] = [];
const listed = new Map<string, Record<string, unknown>>();
/** What central's email API was asked to send, and whether it refuses the next one. */
const emails: { template: string; to: string; params: Record<string, string> }[] = [];
let emailDown = false;

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (request.url === CENTRAL + CENTRAL_KEYS_PATH) return Response.json(await centralKeys());
  if (url.pathname === '/v1/tenants' && request.method === 'POST') {
    const body = (await request.json()) as Record<string, string>;
    const stated = (await (
      await app.request(`${body.public_url}/.well-known/embassys-tenant`)
    ).json()) as Record<string, unknown>;
    const entry = { ...stated, status: 'active' };
    listed.set(body.name!, entry);
    return Response.json(entry, { status: 201 });
  }
  if (url.pathname.startsWith('/v1/tenants/')) {
    const entry = listed.get(decodeURIComponent(url.pathname.split('/').at(-1)!));
    return entry
      ? Response.json(entry)
      : Response.json({ error: 'tenant_not_found' }, { status: 404 });
  }
  if (url.pathname === '/v1/email/send') {
    if (emailDown) return Response.json({ error: 'unavailable' }, { status: 503 });
    emails.push((await request.json()) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  if (url.pathname === '/relay/v1/devices' && request.method === 'POST') {
    const body = (await request.json()) as { platform: string; app_id: string; token: string };
    expect(body).toMatchObject({ platform: 'apns', app_id: 'ai.embassys.app' });
    const handle = `rly_${body.token.slice(0, 32)}`;
    relayed.set(handle, body.token);
    return Response.json({ handle });
  }
  if (url.pathname.startsWith('/relay/v1/devices/') && request.method === 'DELETE') {
    forgotten.push(decodeURIComponent(url.pathname.split('/').at(-1)!));
    return new Response(null, { status: 204 });
  }
  if (url.pathname === '/relay/v1/send') {
    const body = (await request.json()) as {
      handle: string;
      message: (typeof sent)[number]['message'];
    };
    if (dead.has(body.handle))
      return Response.json({ status: 'invalid_device', code: 410, reason: 'Unregistered' });
    sent.push({ token: relayed.get(body.handle)!, handle: body.handle, message: body.message });
    return Response.json({ status: 'delivered', code: 200, reason: null });
  }
  return new Response('unexpected', { status: 599 });
}

let keysDocument: Record<string, unknown> | null = null;
async function centralKeys() {
  if (keysDocument) return keysDocument;
  const key = await loadPrivate(await generatePrivateText());
  const now = Date.now();
  keysDocument = {
    issuer: CENTRAL,
    name: CENTRAL_NAME,
    keys: [
      {
        kid: key.kid,
        alg: 'ed25519',
        public_key: key.publicKey,
        status: 'current',
        not_before: new Date(now - 86_400_000).toISOString(),
        not_after: new Date(now + 86_400_000).toISOString(),
      },
    ],
  };
  return keysDocument;
}

/** A phone: its session, its keys and its device token. */
interface Phone {
  session: string;
  keys: CryptoKeyPair;
  authSecret: string;
  token: string;
}

async function registerPhone(email: string, password: string, prefix: string, install?: string) {
  const session = await phoneSession(() => app, email, password);
  const keys = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair;
  const authSecret = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const tokenHex = prefix.repeat(32);
  const registered = await app.request(`${BASE}/v1/push-devices`, {
    method: 'POST',
    headers: { 'x-envoy-mobile-session': session, 'content-type': 'application/json' },
    body: JSON.stringify({
      platform: 'apns',
      app_id: 'ai.embassys.app',
      environment: 'production',
      token: tokenHex,
      public_key: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))),
      auth_secret: authSecret,
      ...(install ? { install_id: install } : {}),
    }),
  });
  expect(registered.status, await registered.clone().text()).toBe(200);
  return { session, keys, authSecret, token: tokenHex } satisfies Phone;
}

/** What each phone was sent since the last look, opened as the phone opens it. */
async function received(phone: Phone): Promise<Record<string, unknown>[]> {
  await embassy.idle();
  const mine = sent.filter((s) => s.token === phone.token);
  sent.splice(0, sent.length, ...sent.filter((s) => s.token !== phone.token));
  return Promise.all(
    mine.map(async ({ message }) => {
      const plain = await openPush(fromB64url(message.sealed), phone.keys, phone.authSecret);
      const body = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
      const quiet = message.action === 'clear' || message.level === 'background';
      return {
        ...body,
        // What Apple is told: how loud, and the line it shows if the app can't open it.
        _level: quiet ? 'background' : message.level,
        _action: body.clear ? 'clear' : 'show',
        _fallback: quiet ? null : message.fallback,
      };
    }),
  );
}

/** A call to the client API from a phone's session. */
const asPhone = (phone: Phone, path: string, body?: unknown, method = 'POST') =>
  app.request(`${BASE}${path}`, {
    method,
    headers: { 'x-envoy-mobile-session': phone.session, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let adminPhone: Phone;
let maxPhone: Phone;

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    ...embassyOptionsFromEnv({
      EMBASSY_SECRET: SECRET,
      // No Apple or Google keys: pushes go through central's relay (D145).
      CENTRAL_URL: CENTRAL,
    }),
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
    },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
    // Quick retries at once; what is not due yet waits for the next job.
    testing: { sleep: async () => {} },
    // Embassys' brand (D113): the phone's fallback names it.
    brand: { name: 'Embassys' },
  });
  app = embassy.app;
  await setUp(owner);
  const joined = await owner.json('/v1/admin/federation', { name: 'family', apiKey: API_KEY });
  expect(joined.status, await joined.clone().text()).toBe(200);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  expect(
    (
      await member.json('/v1/invites/accept', {
        token: link.split('/').at(-1),
        name: 'Max',
        password: 'member-password-1',
      })
    ).status,
  ).toBe(200);
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  token = await assistantToken(() => app, member, CLIENT, CALLBACK);

  adminPhone = await registerPhone(ADMIN.email, ADMIN.password, 'ab', INSTALL);
  maxPhone = await registerPhone('max@example.com', 'member-password-1', 'cd');
  // The admin's phone is also their location.
  const connected = await app.request(`${BASE}/v1/location/devices`, {
    method: 'POST',
    headers: {
      'x-envoy-mobile-session': adminPhone.session,
      'x-envoy-install': INSTALL,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'Ada’s phone' }),
  });
  expect(connected.status).toBe(201);
  await received(adminPhone);
  await received(maxPhone);
});
afterAll(() => harness.close());

let requestId: string;

describe('push to the phone apps', () => {
  let requestNotice: Record<string, unknown>;

  test('a request reaches the owner’s phone, naming who asks and for what only', async () => {
    const asked = await toolCall(() => app, token, 'read_location', {
      target: 'admin',
      purpose: 'Pick you up from the station',
    });
    expect(asked).toMatchObject({ status: 'waiting' });
    requestId = asked.request_id as string;
    const maxId = ((await (await member.request('/v1/me')).json()) as { id: string }).id;
    const [notice, ...more] = await received(adminPhone);
    expect(more).toEqual([]);
    expect(notice).toEqual({
      v: 1,
      id: expect.any(String),
      kind: 'request',
      body: 'Max’s assistant (max@example.com) asks to see where you are',
      thread: maxId,
      target: { type: 'request', id: requestId },
      badge: 1,
      tenant: 'family',
      _level: 'time-sensitive',
      _action: 'show',
      _fallback: 'Something needs you in Embassys',
    });
    // Never the purpose the assistant wrote.
    expect(JSON.stringify(notice)).not.toContain('station');
    requestNotice = notice!;
    expect(await received(maxPhone)).toEqual([]);
  });

  test('approving clears it on the owner’s phone and tells the requester', async () => {
    const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
    const [device] = await harness.storage.system.connections.list(idOf('user', ownerId));
    const approved = await owner.json(`/v1/requests/${requestId}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [device!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status, await approved.clone().text()).toBe(201);
    expect(await received(adminPhone)).toEqual([
      {
        v: 1,
        clear: [requestNotice.id],
        badge: 0,
        tenant: 'family',
        // A clear is silent: Apple shows nothing.
        _level: 'background',
        _action: 'clear',
        _fallback: null,
      },
    ]);
    expect(await received(maxPhone)).toMatchObject([
      {
        v: 1,
        kind: 'update',
        body: 'Ada approved your request to see where they are',
        thread: ownerId,
        target: { type: 'sent_request', id: requestId },
        _level: 'passive',
      },
    ]);
  });

  test('a read wakes only the phone that answers, silently, with the ask alone', async () => {
    const waiting = await toolCall(() => app, token, 'read_location', { target: 'admin' });
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = await received(adminPhone);
    expect(ask).toEqual({
      v: 1,
      id: expect.any(String),
      kind: 'locate',
      ask: expect.any(String),
      tenant: 'family',
      _level: 'background',
      _action: 'show',
      _fallback: null,
    });
    // Answering it clears nothing, as nothing was shown.
    const answered = await app.request(`${BASE}/v1/location/asks/${String(ask!.ask)}`, {
      method: 'POST',
      headers: {
        'x-envoy-mobile-session': adminPhone.session,
        'x-envoy-install': INSTALL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        latitude: 51.5,
        longitude: -0.14,
        captured_at: new Date().toISOString(),
      }),
    });
    expect(answered.status).toBe(204);
    expect(await received(adminPhone)).toEqual([]);
    expect(await received(maxPhone)).toEqual([]);
  });

  test('an ask to join reaches the person’s other phones and clears once approved (D230)', async () => {
    const maxId = ((await (await member.request('/v1/me')).json()) as { id: string }).id;
    const secret = await makeSecret();
    const root = await rootOf(secret);
    const appDevice = async (credentialId: string, name: string) => {
      const key = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
      const statement = deviceStatement({ userId: maxId, credentialId, publicKey: key.publicKey });
      return {
        kind: 'app',
        credential_id: credentialId,
        name,
        public_key: key.publicKey,
        vouch: await vouch(root, statement),
        root_copy: await sealTo(
          key.publicKey,
          new TextEncoder().encode(secret),
          contexts.device(maxId, credentialId),
        ),
      };
    };
    const pixel = await appDevice('app-pixel', 'Pixel 8');
    const set = await asPhone(maxPhone, '/v1/keys/root', {
      vouch_public_key: root.vouchPublicKey,
      lock_public_key: root.lock.publicKey,
      device: pixel,
    });
    expect(set.status, await set.clone().text()).toBe(201);
    // A tablet of Max's, with push on, asks to join.
    const tabletPhone = await registerPhone('max@example.com', 'member-password-1', 'ef');
    const tablet = await appDevice('app-tablet', 'Tab S9');
    const { kind, credential_id, name, public_key } = tablet;
    expect(
      (await asPhone(tabletPhone, '/v1/keys/join', { kind, credential_id, name, public_key }))
        .status,
    ).toBe(201);
    const [notice, ...more] = await received(maxPhone);
    expect(more).toEqual([]);
    expect(notice).toEqual({
      v: 1,
      id: expect.any(String),
      kind: 'device_join',
      body: 'Tab S9 asks to be one of your devices. Approve it with the code it shows',
      thread: 'keys',
      target: { type: 'advanced_protection', id: expect.stringMatching(/^app-tablet@\d+$/) },
      badge: 0,
      tenant: 'family',
      _level: 'time-sensitive',
      _action: 'show',
      _fallback: 'Something needs you in Embassys',
    });
    // The tablet asking is not told of its own ask, and nobody else is told.
    expect(await received(tabletPhone)).toEqual([]);
    expect(await received(adminPhone)).toEqual([]);

    // The Pixel approves it by adding the tablet: the notice clears.
    expect((await asPhone(maxPhone, '/v1/keys/devices', tablet)).status).toBe(201);
    expect(await received(maxPhone)).toEqual([
      expect.objectContaining({ clear: [notice!.id], _action: 'clear' }),
    ]);

    // A new ask that is declined clears too.
    const fold = await appDevice('app-fold', 'Pixel Fold');
    await asPhone(tabletPhone, '/v1/keys/join', {
      kind: fold.kind,
      credential_id: fold.credential_id,
      name: fold.name,
      public_key: fold.public_key,
    });
    const [again] = await received(maxPhone);
    expect(again).toMatchObject({
      kind: 'device_join',
      body: expect.stringContaining('Pixel Fold'),
    });
    expect((await asPhone(maxPhone, '/v1/keys/join', undefined, 'DELETE')).status).toBe(204);
    expect(await received(maxPhone)).toEqual([expect.objectContaining({ clear: [again!.id] })]);
    await received(tabletPhone);
  });

  test('an agent’s sign-in asks the phones to unlock the accounts, and clears once answered (D231)', async () => {
    // Max's accounts get advanced protection (his root was set above).
    expect((await asPhone(maxPhone, '/v1/keys/lock')).status).toBe(200);
    const browserKey = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const asked = await member.json('/v1/keys/sign-in', {
      client_id: CLIENT,
      public_key: browserKey,
    });
    expect(asked.status, await asked.clone().text()).toBe(201);
    expect(await asked.json()).toEqual({
      expires_at: expect.any(String),
      apps: [
        { platform: 'ios', url: `com.embassys.ios://sign-in?server=${encodeURIComponent(BASE)}` },
        {
          platform: 'android',
          url: `ai.embassys.envoy://sign-in?server=${encodeURIComponent(BASE)}`,
        },
      ],
    });
    const [notice, ...more] = await received(maxPhone);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({
      kind: 'agent_sign_in',
      body: 'Example Agent wants to connect. Approve it with the number on your screen',
      thread: 'keys',
      target: { type: 'agent_sign_in', id: browserKey },
      _level: 'time-sensitive',
    });
    expect(await received(adminPhone)).toEqual([]);
    // The phone reads the ask, and answers it with the keys locked to the browser's key.
    const read = await asPhone(maxPhone, '/v1/keys/sign-in', undefined, 'GET');
    expect(await read.json()).toEqual({
      ask: {
        client_name: 'Example Agent',
        public_key: browserKey,
        answer: null,
        expires_at: expect.any(String),
      },
    });
    const wrong = await asPhone(maxPhone, '/v1/keys/sign-in/answer', {
      public_key: b64url(new Uint8Array(32)),
      answer: 'x1.sealed',
    });
    expect(wrong.status).toBe(409);
    expect(
      (
        await asPhone(maxPhone, '/v1/keys/sign-in/answer', {
          public_key: browserKey,
          answer: 'x1.sealed',
        })
      ).status,
    ).toBe(204);
    expect(await received(maxPhone)).toEqual([
      expect.objectContaining({ clear: [notice!.id], _action: 'clear' }),
    ]);
    // Only once; the browser reads the answer.
    expect(
      (
        await asPhone(maxPhone, '/v1/keys/sign-in/answer', {
          public_key: browserKey,
          answer: 'x1.again',
        })
      ).status,
    ).toBe(409);
    expect(
      ((await (await member.request('/v1/keys/sign-in')).json()) as { ask: { answer: string } }).ask
        .answer,
    ).toBe('x1.sealed');
    // Someone without advanced protection has nothing to ask a phone for.
    const notLocked = await owner.json('/v1/keys/sign-in', {
      client_id: CLIENT,
      public_key: browserKey,
    });
    expect(notLocked.status).toBe(409);
    expect((await member.request('/v1/keys/sign-in', { method: 'DELETE' })).status).toBe(204);
    expect(
      ((await (await member.request('/v1/keys/sign-in')).json()) as { ask: null }).ask,
    ).toBeNull();
  });

  test('the scheduled job resolves what lapsed and leaves nothing waiting', async () => {
    await embassy.runJobs();
    expect(await received(adminPhone)).toEqual([]);
  });
});

describe('the request email', () => {
  test('goes to the owner with who asks and what, and is tried again when it failed', async () => {
    // The first request was emailed when it was made (after Max's invite).
    expect(emails.filter((e) => e.template === 'request')).toMatchObject([
      {
        template: 'request',
        to: ADMIN.email,
        params: {
          url: `${BASE}/app/requests/${requestId}`,
          requested_by: 'Max',
          asks: 'wants to see where you are',
        },
      },
    ]);
    emails.length = 0;
    const revoked = await member.json(`/v1/grants/${requestId}/revoke`, {});
    expect(revoked.status).toBe(200);
    emailDown = true;
    const asked = await toolCall(() => app, token, 'read_location', { target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting' });
    await received(adminPhone);
    expect(emails).toEqual([]);
    emailDown = false;
    await embassy.runJobs();
    expect(emails).toMatchObject([
      { to: ADMIN.email, params: { url: `${BASE}/app/requests/${String(asked.request_id)}` } },
    ]);
    // Sent once only.
    await embassy.runJobs();
    expect(emails).toHaveLength(1);
  });
});

describe('push wording', () => {
  test('a share link’s use names the link, who read it when known, and its uses (D148)', () => {
    expect(pushText('share_link_used', { label: 'For the plumber', uses: 2, max_uses: 3 })).toBe(
      'Your link “For the plumber” was just opened: 2 of 3 uses',
    );
    expect(pushText('share_link_used', { label: null, uses: 1, max_uses: 1, reader: 'Max' })).toBe(
      'Your share link was just opened by Max: 1 of 1 uses',
    );
  });

  test('a change from the portal says what changed and whom to tell (D149)', () => {
    expect(
      pushText('server_settings_changed', { accepts_external: true, signup_approval: 'manual' }),
    ).toBe(
      'This server was changed from the Embassys portal: people on other servers can ask people here, and new people wait for approval. If nobody here did this, tell Embassys',
    );
    expect(pushText('server_settings_changed', { accepts_external: false })).toBe(
      'This server was changed from the Embassys portal: people on other servers can no longer ask people here. If nobody here did this, tell Embassys',
    );
  });

  test('comes from the catalog’s words for each contract', () => {
    expect(wording('email.query')).toMatchObject({ asks: 'read your emails matching a search' });
    expect(
      pushText('request_received', { name: 'Zara Ali', template: 'calendar.availability' }),
    ).toBe('Zara Ali’s assistant asks to see when you’re busy');
    expect(pushText('request_received', { name: 'Zara', self: true, template: 'nope' })).toBe(
      'Your assistant asks to access your data',
    );
    expect(
      pushText('review_waiting', { name: 'Zara', template: 'email.send_to', action: true }),
    ).toBe('Zara’s assistant wants to send an email as you');
    expect(pushText('review_waiting', { name: 'Zara', yours: true, template: 'email.query' })).toBe(
      'Your assistant has results for you to check',
    );
    expect(pushText('connection_needs_reauth', { account: 'Gmail', people: 3 })).toBe(
      'Sign in to Gmail again. 3 people’s access is paused',
    );
    expect(pushText('connection_needs_reauth', { account: 'Gmail', people: 1 })).toBe(
      'Sign in to Gmail again. 1 person’s access is paused',
    );
    expect(pushText('request_approved', { name: 'Riley', template: 'calendar.read' })).toBe(
      'Riley approved your request to see their calendar',
    );
    expect(pushText('request_denied', { name: 'Riley', template: 'unknown' })).toBe(
      'Riley declined your request',
    );
  });
});

describe("central's push relay (D145)", () => {
  const adminId = async () =>
    idOf('user', ((await (await owner.request('/v1/me')).json()) as { id: string }).id);
  /** Sends the admin's phones pushes: Max withdraws what waits (a clear) and asks again. */
  async function nudgeAdmin() {
    const waiting = (await (
      await member.request('/v1/requests?role=requester&status=pending')
    ).json()) as { id: string }[];
    for (const { id } of waiting) await member.json(`/v1/requests/${id}/withdraw`, {});
    await toolCall(() => app, token, 'read_location', { target: 'admin', purpose: 'Lunch' });
    await embassy.idle();
  }

  test('the server keeps the relay’s handle, never the phone’s token', async () => {
    const devices = await harness.storage.system.pushDevices.list(await adminId());
    expect(devices.map((d) => d.token)).toEqual([`rly_${adminPhone.token.slice(0, 32)}`]);
    expect(JSON.stringify(devices)).not.toContain(adminPhone.token);
  });

  test('an install the relay calls dead is removed, and the relay is told of one removed here', async () => {
    // The admin's second phone, which the relay then calls dead.
    const phone = await registerPhone(ADMIN.email, ADMIN.password, 'ef');
    const handle = `rly_${phone.token.slice(0, 32)}`;
    dead.add(handle);
    await nudgeAdmin();
    const tokens = (await harness.storage.system.pushDevices.list(await adminId())).map(
      (d) => d.token,
    );
    expect(tokens).not.toContain(handle);
    expect(tokens).toContain(`rly_${adminPhone.token.slice(0, 32)}`);
    // Max's other phone, removed from the app: the relay forgets it.
    const maxId = idOf(
      'user',
      ((await (await member.request('/v1/me')).json()) as { id: string }).id,
    );
    const [mine] = await harness.storage.system.pushDevices.list(maxId);
    const removed = await app.request(`${BASE}/v1/push-devices/${mine!.id}`, {
      method: 'DELETE',
      headers: { 'x-envoy-mobile-session': maxPhone.session, 'content-type': 'application/json' },
    });
    expect(removed.status, await removed.clone().text()).toBe(204);
    expect(forgotten).toEqual([`rly_${maxPhone.token.slice(0, 32)}`]);
  });

  test('an install that registered its own token before the relay is removed at its first push', async () => {
    const id = await adminId();
    const [kept] = await harness.storage.system.pushDevices.list(id);
    const { id: _, lastSeenAt: __, createdAt: ___, ...device } = kept!;
    await harness.storage.system.pushDevices.remove(id, kept!.id);
    await harness.storage.system.pushDevices.save(
      { ...device, token: 'ab'.repeat(32) },
      new Date(),
    );
    const before = sent.length;
    await nudgeAdmin();
    expect(sent.length).toBe(before);
    expect((await harness.storage.system.pushDevices.list(id)).map((d) => d.token)).toEqual([]);
  });
});

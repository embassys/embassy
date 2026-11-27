/**
 * Pushing straight to Apple and Google (D143): the provider token, the
 * payloads Envoy's apps open, and how each provider's answers end a send.
 */
import { b64url, fromB64url } from '@embassys/core';
import { describe, expect, test } from 'vite-plus/test';
import {
  apnsPayload,
  DirectPush,
  FCM_TOKEN_URL,
  fcmMessage,
  type SealedPush,
} from '../src/push/index.ts';
import { pemBody } from '../src/push/jwt.ts';

const pem = (der: ArrayBuffer) =>
  `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))
    .match(/.{1,64}/g)!
    .join('\n')}\n-----END PRIVATE KEY-----`;

async function appleKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  return { pair, pem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey)) };
}

async function googleKey() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return { pair, pem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey)) };
}

/** A fake provider: each request recorded, each answer from `reply`. */
function provider(reply: (request: Request, body: string) => Response | Promise<Response>) {
  const seen: { request: Request; body: string }[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.clone().text();
    seen.push({ request, body });
    return reply(request, body);
  };
  return { seen, fetch };
}

const push = (over: Partial<SealedPush> = {}): SealedPush => ({
  id: '0190d3a4-0000-7000-8000-000000000001',
  action: 'show',
  sealed: new Uint8Array([1, 2, 3, 250]),
  collapseId: 'note-1',
  level: 'time-sensitive',
  fallback: 'Something needs you in Embassys',
  expiresAt: new Date('2030-01-01T00:00:00Z'),
  ...over,
});
const IPHONE = {
  platform: 'apns' as const,
  appId: 'ai.embassys.app',
  environment: 'production' as const,
  token: 'ab'.repeat(32),
};
const ANDROID = {
  platform: 'fcm' as const,
  appId: 'ai.embassys.envoy',
  environment: 'production' as const,
  token: 'fcm-token:abc_123',
};

async function verifies(jwt: string, key: CryptoKey, params: AlgorithmIdentifier | EcdsaParams) {
  const [header, claims, signature] = jwt.split('.') as [string, string, string];
  return crypto.subtle.verify(
    params,
    key,
    fromB64url(signature),
    new TextEncoder().encode(`${header}.${claims}`),
  );
}

describe('Apple', () => {
  test('sends the sealed body with a signed provider token over the HTTP/2 fetch', async () => {
    const key = await appleKey();
    const apple = provider(() => new Response(null, { status: 200 }));
    const channel = new DirectPush({
      credentials: { apns: { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: key.pem } },
      fetch: () => Promise.reject(new Error('not over HTTP/1.1')),
      http2Fetch: apple.fetch,
    });
    expect(channel.platforms).toEqual(['apns']);
    expect(await channel.send(IPHONE, push())).toEqual({
      status: 'delivered',
      code: 200,
      reason: null,
    });
    const [{ request, body }] = apple.seen as [{ request: Request; body: string }];
    expect(request.url).toBe(`https://api.push.apple.com/3/device/${IPHONE.token}`);
    expect(Object.fromEntries(request.headers)).toMatchObject({
      'apns-topic': 'ai.embassys.app',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': 'note-1',
      'apns-expiration': String(Date.parse('2030-01-01T00:00:00Z') / 1000),
    });
    expect(JSON.parse(body)).toEqual({
      aps: {
        alert: { body: 'Something needs you in Embassys' },
        'mutable-content': 1,
        'interruption-level': 'time-sensitive',
        sound: 'default',
      },
      e: b64url(new Uint8Array([1, 2, 3, 250])),
    });
    const jwt = request.headers.get('authorization')!.replace(/^bearer /, '');
    const [header, claims] = jwt
      .split('.')
      .slice(0, 2)
      .map((part) => JSON.parse(new TextDecoder().decode(fromB64url(part)))) as [
      Record<string, string>,
      Record<string, unknown>,
    ];
    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'KEY1234567' });
    expect(claims).toMatchObject({ iss: 'TEAM123456', iat: expect.any(Number) });
    expect(await verifies(jwt, key.pair.publicKey, { name: 'ECDSA', hash: 'SHA-256' })).toBe(true);
  });

  test('a clear and an ask are silent background pushes; a development install goes to the sandbox', async () => {
    expect(apnsPayload(push({ action: 'clear' }))).toEqual({
      aps: { 'content-available': 1 },
      e: 'AQID-g',
    });
    expect(apnsPayload(push({ level: 'background' }))).toEqual({
      aps: { 'content-available': 1 },
      e: 'AQID-g',
    });
    expect(apnsPayload(push({ level: 'passive' })).aps).not.toHaveProperty('sound');
    const key = await appleKey();
    const apple = provider(() => new Response(null, { status: 200 }));
    const channel = new DirectPush({
      credentials: { apns: { teamId: 'T', keyId: 'K', privateKey: key.pem } },
      fetch: apple.fetch,
      http2Fetch: apple.fetch,
    });
    await channel.send({ ...IPHONE, environment: 'development' }, push({ action: 'clear' }));
    const { request } = apple.seen[0]!;
    expect(request.url.startsWith('https://api.sandbox.push.apple.com/3/device/')).toBe(true);
    expect(request.headers.get('apns-push-type')).toBe('background');
    expect(request.headers.get('apns-priority')).toBe('5');
  });

  test('a stale provider token is made again once; a dead token, a busy Apple and the rest end as each should', async () => {
    const key = await appleKey();
    let answers = [
      Response.json({ reason: 'ExpiredProviderToken' }, { status: 403 }),
      new Response(null, { status: 200 }),
    ];
    const apple = provider(() => answers.shift()!);
    const channel = new DirectPush({
      credentials: { apns: { teamId: 'T', keyId: 'K', privateKey: key.pem } },
      fetch: apple.fetch,
      http2Fetch: apple.fetch,
    });
    expect((await channel.send(IPHONE, push())).status).toBe('delivered');
    expect(apple.seen).toHaveLength(2);
    for (const [answer, status] of [
      [Response.json({ reason: 'Unregistered' }, { status: 410 }), 'invalid_device'],
      [Response.json({ reason: 'BadDeviceToken' }, { status: 400 }), 'invalid_device'],
      [Response.json({ reason: 'TooManyRequests' }, { status: 429 }), 'retry'],
      [Response.json({ reason: 'InternalServerError' }, { status: 500 }), 'retry'],
      [Response.json({ reason: 'PayloadTooLarge' }, { status: 413 }), 'failed'],
    ] as const) {
      answers = [answer];
      expect((await channel.send(IPHONE, push())).status).toBe(status);
    }
  });

  test('without an HTTP/2 fetch (Workers), Apple is not sent to and nothing is retried', async () => {
    const key = await appleKey();
    const channel = new DirectPush({
      credentials: { apns: { teamId: 'T', keyId: 'K', privateKey: key.pem } },
      fetch: () => Promise.reject(new Error('never')),
    });
    expect(channel.platforms).toEqual([]);
    expect(await channel.send(IPHONE, push())).toEqual({
      status: 'failed',
      code: null,
      reason: 'platform_not_configured',
    });
  });

  test('an install registered when central relayed is dropped, so it registers again', async () => {
    const key = await appleKey();
    const apple = provider(() => new Response(null, { status: 200 }));
    const channel = new DirectPush({
      credentials: { apns: { teamId: 'T', keyId: 'K', privateKey: key.pem } },
      fetch: apple.fetch,
      http2Fetch: apple.fetch,
    });
    expect(await channel.send({ ...IPHONE, token: `rly_${'0'.repeat(32)}` }, push())).toEqual({
      status: 'invalid_device',
      code: null,
      reason: 'relay_handle',
    });
    expect(apple.seen).toEqual([]);
  });
});

describe('Google', () => {
  test('exchanges a signed grant for a token once, and sends a data-only message', async () => {
    const key = await googleKey();
    const google = provider((request) =>
      request.url === FCM_TOKEN_URL
        ? Response.json({ access_token: 'ya29.test', expires_in: 3600 })
        : Response.json({ name: 'projects/p/messages/1' }),
    );
    const channel = new DirectPush({
      credentials: {
        fcm: {
          projectId: 'embassys-app',
          clientEmail: 'push@embassys-app.iam.gserviceaccount.com',
          privateKey: key.pem,
        },
      },
      fetch: google.fetch,
    });
    expect(channel.platforms).toEqual(['fcm']);
    expect((await channel.send(ANDROID, push())).status).toBe('delivered');
    expect((await channel.send(ANDROID, push({ action: 'clear' }))).status).toBe('delivered');
    const [grant, first, second] = google.seen as [
      { request: Request; body: string },
      { request: Request; body: string },
      { request: Request; body: string },
    ];
    expect(google.seen).toHaveLength(3);
    const assertion = new URLSearchParams(grant.body).get('assertion')!;
    expect(await verifies(assertion, key.pair.publicKey, { name: 'RSASSA-PKCS1-v1_5' })).toBe(true);
    expect(
      JSON.parse(new TextDecoder().decode(fromB64url(assertion.split('.')[1]!))),
    ).toMatchObject({
      iss: 'push@embassys-app.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: FCM_TOKEN_URL,
    });
    expect(first.request.url).toBe(
      'https://fcm.googleapis.com/v1/projects/embassys-app/messages:send',
    );
    expect(first.request.headers.get('authorization')).toBe('Bearer ya29.test');
    const message = JSON.parse(first.body) as ReturnType<typeof fcmMessage>;
    expect(message.message).toMatchObject({
      token: ANDROID.token,
      data: { e: 'AQID-g', a: 'show', nid: 'note-1', level: 'time-sensitive' },
      android: { collapse_key: 'note-1', priority: 'high' },
    });
    // Nothing for Google to show: no `notification` block.
    expect(message.message).not.toHaveProperty('notification');
    expect(
      (JSON.parse(second.body) as ReturnType<typeof fcmMessage>).message.android.priority,
    ).toBe('normal');
  });

  test('a refused token is fetched again once; a dead install and a busy Google end as each should', async () => {
    const key = await googleKey();
    let sends: Response[] = [Response.json({}, { status: 401 }), Response.json({})];
    const google = provider((request) =>
      request.url === FCM_TOKEN_URL ? Response.json({ access_token: 't' }) : sends.shift()!,
    );
    const channel = new DirectPush({
      credentials: { fcm: { projectId: 'p', clientEmail: 'e@p', privateKey: key.pem } },
      fetch: google.fetch,
    });
    expect((await channel.send(ANDROID, push())).status).toBe('delivered');
    const fcmError = (code: string, status: number) =>
      Response.json(
        {
          error: {
            status: 'X',
            details: [
              { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code },
            ],
          },
        },
        { status },
      );
    for (const [answer, status] of [
      [fcmError('UNREGISTERED', 404), 'invalid_device'],
      [fcmError('QUOTA_EXCEEDED', 429), 'retry'],
      [fcmError('THIRD_PARTY_AUTH_ERROR', 401), 'failed'],
    ] as const) {
      sends = [answer, answer];
      expect((await channel.send(ANDROID, push())).status).toBe(status);
    }
  });
});

test('a key pasted on one line, with \\n for each line break, is read', async () => {
  const key = await appleKey();
  expect(pemBody(key.pem.replaceAll('\n', '\\n')).length).toBeGreaterThan(100);
  expect(() =>
    pemBody('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----'),
  ).toThrow();
});

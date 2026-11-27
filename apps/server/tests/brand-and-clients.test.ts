/**
 * The brand a server shows (D113) and the clients it speaks to (D112): with
 * nothing named, the server's name in the brand type and Embassys' apps and
 * central; with a deployment's own, its brand, phone apps, session header,
 * links and share-link prefix, while what the Embassys apps already send keeps
 * working (docs/compatibility.md).
 */
import { EMBASSYS_FAVICON, EMBASSYS_WORDMARK, FAVICON } from '@embassys/design';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { resolveClients } from '../src/clients.ts';
import { readDeployment } from '../src/headless.ts';
import { createEmbassy, StartProblem, type EmbassyOptions } from '../src/index.ts';
import { ADMIN, BASE, Browser, phoneSession, SECRET, setUp } from './helpers.ts';

const unexpected = () => Promise.resolve(new Response('unexpected', { status: 599 }));
const harnesses: Awaited<ReturnType<typeof testStorage>>[] = [];
afterAll(async () => {
  for (const harness of harnesses) await harness.close();
});

async function server(
  options: Pick<EmbassyOptions, 'brand' | 'clients' | 'links'> = {},
): Promise<Hono> {
  const harness = await testStorage();
  harnesses.push(harness);
  const { app } = await createEmbassy({
    secret: SECRET,
    ...options,
    storage: harness.storage,
    platform: { fetch: unexpected, fetchClientMetadata: unexpected },
  });
  return app;
}

/** Registers a phone for push, as the Embassys apps do on every launch. */
async function pushDevice(app: Hono, session: string, header: string, appId: string) {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return app.request(`${BASE}/v1/push-devices`, {
    method: 'POST',
    headers: { [header]: session, 'content-type': 'application/json' },
    body: JSON.stringify({
      platform: 'apns',
      app_id: appId,
      environment: 'production',
      token: 'ab'.repeat(32),
      public_key: b64(raw),
      auth_secret: b64(crypto.getRandomValues(new Uint8Array(16))),
    }),
  });
}

describe('with nothing named', () => {
  let app: Hono;
  const admin = new Browser(() => app);
  beforeAll(async () => {
    app = await server();
    await setUp(admin);
    const named = await admin.json('/v1/admin/server', { serverName: 'Family', publicUrl: BASE });
    expect(named.status).toBe(200);
  });

  test("the brand is the server's name, in the brand type", async () => {
    const setup = (await (await admin.request('/app/api/setup')).json()) as Record<string, unknown>;
    expect(setup.server_name).toBe('Family');
    expect(setup).not.toHaveProperty('brand');
    const signIn = (await (await admin.request('/app/api/sign-in')).json()) as object;
    expect(signIn).not.toHaveProperty('brand');
    // A page the server draws itself: a link from an email that does not work.
    const page = await (await admin.request('/unsubscribe')).text();
    expect(page).toContain('<title>This link does not work · Family</title>');
    // No brand named: no wordmark above the card, the page names the server in its title (D194).
    expect(page).not.toContain('class="wmark');
    expect(page).not.toContain('wm-svg');
    // A neutral mark, not Embassys' b.
    expect(page).toContain(`<link rel="icon" href="${FAVICON}" type="image/svg+xml">`);
    expect(page).not.toContain(EMBASSYS_FAVICON);
  });

  test("Embassys' apps and central stay the defaults", async () => {
    const data = (await (await admin.request('/v1/admin')).json()) as Record<string, unknown>;
    expect(data).toMatchObject({
      centralName: 'Embassys',
      portalUrl: 'https://central.embassys.ai/portal',
    });
    const session = await phoneSession(() => app, ADMIN.email, ADMIN.password);
    const known = await pushDevice(app, session, 'x-envoy-mobile-session', 'ai.embassys.app');
    // Past the app check: this server is on no central, so nothing relays a push.
    expect(known.status).toBe(503);
  });
});

describe("with the deployment's own", () => {
  let app: Hono;
  const admin = new Browser(() => app);
  beforeAll(async () => {
    app = await server({
      brand: { name: 'Acme', wordmark: EMBASSYS_WORDMARK, favicon: '/assets/acme.ico' },
      clients: {
        mobileApps: [{ platform: 'ios', bundleId: 'com.acme.app', callbackScheme: 'acme' }],
        sessionHeader: 'X-Acme-Session',
        central: null,
        linkTokenPrefix: 'acme_link',
      },
      links: (publicUrl) => ({ login: () => `${publicUrl}/app/sign-in` }),
    });
    await setUp(admin);
  });

  test('names its brand to the app, the pages and the card', async () => {
    const setup = (await (await admin.request('/app/api/setup')).json()) as Record<string, unknown>;
    expect(setup.brand).toEqual({
      name: 'Acme',
      wordmark: EMBASSYS_WORDMARK,
      favicon: '/assets/acme.ico',
    });
    const page = await (await admin.request('/unsubscribe')).text();
    expect(page).toContain('<title>This link does not work · Acme</title>');
    expect(page).toContain('<link rel="icon" href="/assets/acme.ico">');
    // Embassys' wordmark, named: the outlines inline.
    expect(page).toContain('class="wm-svg"');
  });

  test("signs phones in to its own app, in its header or the Embassys apps'", async () => {
    const session = await phoneSession(() => app, ADMIN.email, ADMIN.password);
    for (const header of ['x-acme-session', 'x-envoy-mobile-session'])
      expect((await app.request(`${BASE}/v1/me`, { headers: { [header]: session } })).status).toBe(
        200,
      );
    const android = await app.request(`${BASE}/auth/mobile/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge: 'a'.repeat(43),
        state: 'b'.repeat(32),
        platform: 'android',
      }),
    });
    expect(android.status).toBe(422);
    expect(await android.json()).toMatchObject({ reason: 'unsupported_platform' });
    // Push only for its app.
    const embassys = await pushDevice(app, session, 'x-acme-session', 'ai.embassys.app');
    expect(embassys.status).toBe(422);
    expect(await embassys.json()).toMatchObject({ reason: 'unknown_app' });
    expect((await pushDevice(app, session, 'x-acme-session', 'com.acme.app')).status).toBe(503);
  });

  test('sends people to its links, and has no central to join', async () => {
    expect((await admin.request('/')).headers.get('location')).toBe('/app/home');
    expect((await new Browser(() => app).request('/')).headers.get('location')).toBe(
      '/app/sign-in',
    );
    const signIn = (await (await admin.request('/v1/admin/sign-in')).json()) as {
      signInUrl: string;
    };
    expect(signIn.signInUrl).toBe(`${BASE}/app/sign-in`);
    const data = (await (await admin.request('/v1/admin')).json()) as Record<string, unknown>;
    expect(data).toMatchObject({ centralName: null, portalUrl: null });
    const joined = await admin.json('/v1/admin/federation', { name: 'acme', apiKey: 'x' });
    expect(joined.status).toBe(400);
  });

  test('takes share links with its prefix and with envoy_link_', async () => {
    const named = async (target: string) =>
      (await (
        await admin.request(`/v1/access?role=requester&target=${encodeURIComponent(target)}`)
      ).json()) as Record<string, unknown>;
    for (const token of ['acme_link_nope', 'envoy_link_nope'])
      expect(await named(token), token).toMatchObject({ reason: 'share_link_not_found' });
    expect(await named('other_link_nope')).not.toMatchObject({ reason: 'share_link_not_found' });
  });
});

describe('what a deployment names', () => {
  test('is checked before the server starts', () => {
    expect(() =>
      resolveClients({
        mobileApps: [{ platform: 'ios', bundleId: 'x', callbackScheme: 'https' }],
        sessionHeader: 'cookie',
        linkTokenPrefix: 'Bad-Prefix',
      }),
    ).toThrow(StartProblem);
    expect(() => resolveClients({ webApps: ['https://app.example/path'] })).toThrow(StartProblem);
    expect(
      resolveClients({ central: { url: 'https://central.example/', name: 'Embassys' } }),
    ).toEqual({
      mobileApps: [
        { platform: 'ios', bundleId: 'ai.embassys.app', callbackScheme: 'com.embassys.ios' },
        { platform: 'android', bundleId: 'ai.embassys.app', callbackScheme: 'ai.embassys.envoy' },
      ],
      sessionHeaders: ['x-envoy-mobile-session'],
      central: { url: 'https://central.example', name: 'Embassys' },
      linkTokenPrefix: 'envoy_link',
      webApps: ['https://app.embassys.ai', 'https://staging.embassys.ai'],
    });
  });

  test("a headless server's brand comes from its variables", () => {
    const env = {
      EMBASSY_HEADLESS: '1',
      EMBASSY_PUBLIC_URL: 'https://acme.example',
      EMBASSY_OIDC_ISSUER: 'https://id.example',
      EMBASSY_OIDC_CLIENT_ID: 'c',
      EMBASSY_OIDC_CLIENT_SECRET: 's',
      EMBASSY_OIDC_LABEL: 'Acme ID',
      EMBASSY_BRAND_NAME: 'Acme',
      EMBASSY_BRAND_WORDMARK: EMBASSYS_WORDMARK,
    };
    expect(readDeployment(env).deployment?.brand).toEqual({
      name: 'Acme',
      wordmark: EMBASSYS_WORDMARK,
    });
    expect(readDeployment({ ...env, EMBASSY_BRAND_FAVICON: '//evil.example/x' }).problems).toEqual([
      'EMBASSY_BRAND_FAVICON must be a path on the server or an https address',
    ]);
    expect(readDeployment({ EMBASSY_BRAND_NAME: 'Acme' }).problems).toEqual([
      'EMBASSY_BRAND_NAME only apply with EMBASSY_HEADLESS=1; set it or remove them',
    ]);
  });
});

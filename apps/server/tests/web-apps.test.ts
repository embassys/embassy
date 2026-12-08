/**
 * Another deployment's web app signing people in here and calling the API from
 * the browser (D152): the phone sign-in with `platform: 'web'`, back to the web
 * app's own page with `iss`, a short session in the phone's header, and CORS
 * for the web apps the deployment names, never with cookies.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';

const WEB_APP = 'https://app.embassys.ai';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      clientIp: () => 'client',
    },
  }));
  await setUp(new Browser(() => app));
});
afterAll(() => harness.close());

/** A call from the web app's page in the browser: its origin, and a session header when it has one. */
function fromWebApp(path: string, init: RequestInit & { token?: string } = {}, origin = WEB_APP) {
  const headers = new Headers(init.headers);
  headers.set('origin', origin);
  if (init.token) headers.set('x-envoy-mobile-session', init.token);
  if (init.body) headers.set('content-type', 'application/json');
  return app.request(`${BASE}${path}`, { ...init, headers, redirect: 'manual' });
}

/** Starts a web sign-in as the web app does. */
async function start(webApp = WEB_APP) {
  const verifier = randomToken(48);
  const state = randomToken();
  const started = await fromWebApp('/auth/mobile/start', {
    method: 'POST',
    body: JSON.stringify({
      challenge: await codeChallenge(verifier),
      state,
      platform: 'web',
      web_app: webApp,
    }),
  });
  return { verifier, state, started };
}

describe('signing in from another server’s web app', () => {
  test('the code goes back to the web app’s page, and the session is short and in the header', async () => {
    const { verifier, state, started } = await start();
    expect(started.status).toBe(200);
    expect(started.headers.get('access-control-allow-origin')).toBe(WEB_APP);
    const { authorization_url } = (await started.json()) as { authorization_url: string };

    const browser = new Browser(() => app);
    expect((await browser.request(authorization_url)).status).toBe(302);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const back = await browser.request('/app/mobile/return');
    expect(back.status).toBe(303);
    const location = new URL(back.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(`${WEB_APP}/app/servers/return`);
    expect(location.searchParams.get('state')).toBe(state);
    expect(location.searchParams.get('iss')).toBe(BASE);
    // The browser stays signed in here, so the next sign-in is one "Continue".
    expect((await browser.request('/v1/me')).status).toBe(200);

    const exchanged = await fromWebApp('/auth/mobile/exchange', {
      method: 'POST',
      body: JSON.stringify({ code: location.searchParams.get('code'), verifier }),
    });
    expect(exchanged.status).toBe(200);
    const { session_token, expires_in } = (await exchanged.json()) as {
      session_token: string;
      expires_in: number;
    };
    expect(expires_in).toBe(3600);

    const me = await fromWebApp('/v1/me', { token: session_token });
    expect(me.status).toBe(200);
    expect(me.headers.get('access-control-allow-origin')).toBe(WEB_APP);
    expect(me.headers.get('access-control-allow-credentials')).toBeNull();
    expect(((await me.json()) as { email: string }).email).toBe(ADMIN.email);
    expect((await fromWebApp('/app/api/setup', { token: session_token })).status).toBe(200);

    // Used, it lasts an hour more, never past 12 hours from sign-in.
    const session = (await harness.db.select().from(schema.session)).find(
      (row) => row.token === session_token,
    )!;
    expect(session.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(session.userAgent).toMatch(/^embassy-web-app;/);

    expect(
      (await fromWebApp('/auth/mobile/logout', { method: 'POST', token: session_token })).status,
    ).toBe(200);
    expect((await fromWebApp('/v1/me', { token: session_token })).status).toBe(401);
  });

  test('a web app the server doesn’t name can’t start one, and gets no CORS', async () => {
    const { started } = await start('https://evil.example.com');
    expect(started.status).toBe(422);
    expect(await started.json()).toMatchObject({ reason: 'unsupported_platform' });
    const preflight = await fromWebApp(
      '/v1/me',
      {
        method: 'OPTIONS',
        headers: {
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'x-envoy-mobile-session',
        },
      },
      'https://evil.example.com',
    );
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('a named web app’s preflight may send the session header', async () => {
    const preflight = await fromWebApp('/v1/me', {
      method: 'OPTIONS',
      headers: {
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-envoy-mobile-session',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(WEB_APP);
    expect(preflight.headers.get('access-control-allow-headers')).toContain(
      'x-envoy-mobile-session',
    );
  });
});

test('a deployment that names no web apps lets none sign in', async () => {
  const other = await testStorage();
  try {
    const { app: closed } = await createEmbassy({
      secret: SECRET,
      storage: other.storage,
      clients: { webApps: [] },
      platform: {
        fetch: async () => new Response('unexpected', { status: 599 }),
        fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
        clientIp: () => 'client',
      },
    });
    await setUp(new Browser(() => closed));
    const refused = await closed.request(`${BASE}/auth/mobile/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: WEB_APP },
      body: JSON.stringify({
        challenge: await codeChallenge(randomToken(48)),
        state: randomToken(),
        platform: 'web',
        web_app: WEB_APP,
      }),
    });
    expect(refused.status).toBe(422);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
  } finally {
    await other.close();
  }
});

describe('the web app here signing in to other servers', () => {
  const ACME = 'https://acme.example.com';

  test('a browser names other servers, picks one and forgets it, in its own cookies', async () => {
    const browser = new Browser(() => app);
    for (const address of [
      'http://acme.example.com',
      'https://localhost',
      'https://10.0.0.1',
      'https://acme.example.com/app',
      'intranet',
      BASE,
    ]) {
      const refused = await browser.json('/app/api/servers', { address });
      expect(refused.status, address).toBe(422);
    }
    const added = await browser.json('/app/api/servers', { address: 'Acme.Example.com' });
    expect(await added.json()).toEqual({ servers: [ACME], active: null });
    expect(await (await browser.request('/app/api/servers')).json()).toEqual({
      servers: [ACME],
      active: null,
    });
    expect(
      (await browser.json('/app/api/servers/active', { origin: 'https://other.example.com' }))
        .status,
    ).toBe(404);
    expect(await (await browser.json('/app/api/servers/active', { origin: ACME })).json()).toEqual({
      servers: [ACME],
      active: ACME,
    });
    // Another site can't change them.
    const forged = await browser.request('/app/api/servers/remove', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: 'https://evil.example.com' },
      body: JSON.stringify({ origin: ACME }),
    });
    expect(forged.status).toBe(403);
    expect(await (await browser.json('/app/api/servers/remove', { origin: ACME })).json()).toEqual({
      servers: [],
      active: null,
    });
  });

  test('the page may call only the servers the browser named, and names the active server in metadata', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const before = await browser.request('/app/home');
    expect(before.headers.get('content-security-policy')).toContain("connect-src 'self';");
    await browser.json('/app/api/servers', { address: ACME });
    const named = await browser.request('/app/home');
    expect(named.headers.get('content-security-policy')).toContain(`connect-src 'self' ${ACME};`);
    const namedHtml = await named.text();
    expect(namedHtml).toContain('embassy-servers');
    expect(namedHtml).toContain('active&#34;:null');
    // With Acme in use, the page metadata selects Acme and never embeds this server's account data.
    await browser.json('/app/api/servers/active', { origin: ACME });
    const page = await (await browser.request('/app/home')).text();
    expect(page).toContain(`active&#34;:&#34;${ACME}&#34;`);
    expect(page).not.toContain(ADMIN.email);
    expect(page).not.toContain(`>${ADMIN.name}<`);
  });
});

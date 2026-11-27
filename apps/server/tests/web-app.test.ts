/**
 * The web app at /app (D25): its pages rendered here with the signed-in
 * person's data (D40), its files, and the few endpoints it calls besides the
 * client API.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import { CLIENT, webApp, type AppRequest } from '@embassys/web';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);
const visitor = new Browser(() => app);
const unexpected = () => Promise.resolve(new Response('unexpected', { status: 599 }));

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: unexpected, fetchClientMetadata: unexpected },
  }));
  await setUp(admin);
});
afterAll(() => harness.close());

describe('the app at /app', () => {
  test('renders the place asked for with the signed-in person, and its script', async () => {
    const response = await admin.request('/app/activity');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const csp = response.headers.get('content-security-policy')!;
    const nonce = /script-src 'self' 'nonce-([0-9a-f]{32})'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    expect(csp).not.toContain('unsafe-inline');
    const html = await response.text();
    const script = /<script[^>]*src="(\/assets\/app\/js\/[^"]+)"/.exec(html)?.[1];
    expect(script && CLIENT[script]).toBeTruthy();
    expect(html).toMatch(/href="\/assets\/app\/app\.[0-9A-Fa-f]+\.css"/);
    expect(html).toContain(`nonce="${nonce}"`);
    // The page came with the person, read from /v1/me as them while rendering.
    expect(html).toContain('header class="topbar');
    expect(html).toContain('Activity');
    // Each page gets its own nonce.
    const again = (await admin.request('/app/activity')).headers.get('content-security-policy');
    expect(again).not.toBe(csp);
    expect((await admin.request('/app')).status).toBeLessThan(400);
  });

  test('sends someone signed out to the one sign-in page', async () => {
    const response = await visitor.request('/app/activity');
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/auth/login?return_to=%2Fapp%2Factivity');
    const me = await visitor.request('/v1/me');
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ error: 'unauthenticated' });
    expect((await visitor.request('/app/api/setup')).status).toBe(401);
  });

  test('comes back to the page after signing in', async () => {
    const login = await visitor.request('/auth/login?return_to=%2Fapp%2Factivity');
    expect(login.status).toBe(302);
    expect(login.headers.get('location')).toBe('/app/login?next=%2Fapp%2Factivity');
    const page = await visitor.request('/app/login?next=%2Fapp%2Factivity');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Sign in');
    // The old sign-in address leads to the app's, query and all.
    expect((await visitor.request('/login?next=%2Fapp%2Factivity')).headers.get('location')).toBe(
      '/app/login?next=%2Fapp%2Factivity',
    );
    for (const elsewhere of [
      'https://evil.example/app',
      '//evil.example/app',
      '/app//evil.example',
    ])
      expect(
        (
          await visitor.request(`/auth/login?return_to=${encodeURIComponent(elsewhere)}`)
        ).headers.get('location'),
      ).toBe('/app/login');
  });

  test('is Home, and the server-rendered pages it replaced lead to it', async () => {
    const at = async (browser: Browser, path: string) => {
      const response = await browser.request(path);
      expect(response.status).toBe(302);
      return response.headers.get('location');
    };
    expect(await at(admin, '/')).toBe('/app/home');
    expect(await at(visitor, '/')).toBe('/app/login');
    expect(await at(admin, '/permissions')).toBe('/app/people?side=yours');
    expect(await at(admin, '/activity')).toBe('/app/activity');
    // A request nobody can see still opens in the app, which says it is not found.
    expect(await at(admin, '/requests/nope')).toBe('/app/requests/nope');
    expect(await at(visitor, '/requests/nope')).toBe(
      '/auth/login?return_to=%2Fapp%2Frequests%2Fnope',
    );
    expect(await at(admin, '/admin')).toBe('/app/admin');
    // Change password, the privacy policy and the terms are the app's pages too.
    expect(await at(admin, '/account/password')).toBe('/app/account#password');
    expect(await at(visitor, '/privacy')).toBe('/app/privacy');
    expect(await at(visitor, '/terms')).toBe('/app/terms');
  });

  test('serves its files for a year, to anyone', async () => {
    const [path, body] = Object.entries(CLIENT)[0]!;
    const response = await visitor.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/javascript');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(await response.text()).toBe(body);
  });

  test('answers the setup the app fetches first, with no token to send back', async () => {
    // Changes are same-origin only by their Origin (hono's csrf), so there is no token.
    expect((await admin.request('/auth/session')).status).toBe(404);
    const setup = await admin.request('/app/api/setup');
    // `admin` is Embassy's, for the account menu's Server admin (D36).
    expect(await setup.json()).toMatchObject({
      mcp_url: `${BASE}/mcp`,
      callback_url: `${BASE}/app/connections/callback`,
      admin: true,
      password: true,
    });
    // The catalog in the contract's shapes: every offered kind of data, and only what can be connected now.
    const { connectors, catalog, definitions } = (await (
      await admin.request('/app/api/setup')
    ).json()) as {
      connectors: { slug: string; backend: string }[];
      catalog: { slug: string; templates: unknown[] }[];
      definitions: { version: string };
    };
    expect(catalog.map((c) => c.slug)).toEqual(
      expect.arrayContaining(['google_calendar', 'google_gmail', 'google_docs']),
    );
    expect(catalog.every((c) => c.templates.length > 0)).toBe(true);
    expect(definitions.version).toEqual(expect.any(String));
    for (const c of connectors) expect(c.backend).toBe('composio.sessions');
  });

  test('changes a password in the account page the account menu links to', async () => {
    expect((await visitor.request('/account/password')).headers.get('location')).toBe('/app/login');
    expect((await admin.request('/account/password')).headers.get('location')).toBe(
      '/app/account#password',
    );
    // The menu's two links and the Password section are in the app's script.
    const scripts = Object.values(CLIENT).join('\n');
    expect(scripts).toContain('/account/password');
    expect(scripts).toContain('/change-password');
    expect(scripts).toContain('Server admin');
  });

  test('signs out from the app, only from its own pages', async () => {
    const elsewhere = await admin.request('/auth/logout', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect(elsewhere.status).toBe(403);
    expect((await admin.request('/v1/me')).status).toBe(200);
    const logout = await admin.request('/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(200);
    expect(await logout.json()).toEqual({ logout_url: '/app/login?signed_out=1' });
    expect((await admin.request('/v1/me')).status).toBe(401);
  });
});

describe("the app's server functions", () => {
  test('are not served: the server’s own build has none', async () => {
    const response = await admin.request('/app/_serverFn/anything', { method: 'POST' });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ reason: 'not_found' });
  });
});

describe('an address nothing serves', () => {
  test('takes a browser into the app, and tells anything else it is not found', async () => {
    const page = await admin.request('/nope', {
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/app');
    const call = await admin.request('/nope');
    expect(call.status).toBe(404);
    expect(await call.json()).toMatchObject({ reason: 'not_found' });
  });
});

describe("a deployment's own build of the app (D68)", () => {
  test('renders every page and serves every file from it instead', async () => {
    const seen: { path: string; me: number }[] = [];
    const own = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: { fetch: unexpected, fetchClientMetadata: unexpected },
      web: webApp(
        {
          fetch: async (request, options) => {
            // It reads the server's own API as the visitor, as the server's build does.
            const api = options?.context?.api as AppRequest['api'];
            const me = await api('/v1/me', { method: 'GET' });
            seen.push({ path: new URL(request.url).pathname, me: me.status });
            return new Response('<p>own build</p>', { headers: { 'content-type': 'text/html' } });
          },
        },
        { '/assets/app/js/own.js': 'own()' },
      ),
    });
    const browser = new Browser(() => own.app);
    await browser.signIn(ADMIN.email, ADMIN.password);
    const page = await browser.request('/app/billing');
    expect(await page.text()).toBe('<p>own build</p>');
    expect(page.headers.get('content-security-policy')).toMatch(/'nonce-[0-9a-f]{32}'/);
    expect(seen).toEqual([{ path: '/app/billing', me: 200 }]);
    expect(await (await browser.request('/assets/app/js/own.js')).text()).toBe('own()');
    const theirs = Object.keys(CLIENT)[0]!;
    expect((await browser.request(theirs)).status).toBe(404);
  });
});

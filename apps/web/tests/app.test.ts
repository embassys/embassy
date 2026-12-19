/**
 * The web app on TanStack Start (D40) in Chromium, as the server serves it:
 * each page rendered on the server with the data it reads from a stubbed API,
 * then the browser taking over.
 */
import { people } from '@embassys/people';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { ASSETS } from '@embassys/design';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import type { AdminData, GuideData, SignInSetup } from '@embassys/contracts';
import { CLIENT, web } from '../src/index.ts';
import CATALOG from '../../../contracts/catalog/catalog.json';
import TEMPLATES from '../../../contracts/catalog/templates.json';

const ORIGIN = 'http://embassy.test';
const ME = {
  id: 'u1',
  handle: 'olive',
  handle_confirmed: true,
  email: 'olive@example.com',
  display_name: 'Olive Owner',
  avatar_url: null,
};
/** What the stub answers; anything else is an empty list, as a new account has. */
const API: Record<string, unknown> = {
  '/app/api/sign-in': {
    setup: false,
    sign_in_links: true,
    server_name: 'Family',
    public_url: ORIGIN,
  },
  '/app/api/invites/good': {
    email: 'sam@example.com',
    server_name: 'Family',
    invited_by: 'Olive Owner',
  },
  '/app/api/consent': {
    client_name: 'Claude',
    client_uri: 'https://claude.ai',
    scopes: ['openid'],
    signed_in: { name: 'Olive Owner', email: 'olive@example.com' },
    locked: false,
  },
  '/v1/me': ME,
  '/v1/blocks/servers': { servers: [] },
  '/v1/access': { role: 'owner', grants: [], saved_links: [], next_cursor: null },
  '/app/api/setup': {
    connectors: [],
    catalog: [],
    callback_url: '',
    mcp_url: `${ORIGIN}/mcp`,
    server_name: 'Family',
    agent_clients: [{ client_id: 'notebook-agent-client', name: 'Notebook agent' }],
  },
  '/v1/credentials': [
    {
      id: 'c1',
      name: 'Claude',
      kind: 'mcp_client',
      client_id: 'claude',
      last_used_at: null,
      expires_at: null,
      revoked_at: null,
      created_at: '2026-10-01T00:00:00Z',
    },
  ],
};
const ADMIN: AdminData = {
  me: 'u1',
  serverName: 'Family',
  publicUrl: ORIGIN,
  people: [
    { id: 'u1', name: 'Olive Owner', email: 'olive@example.com', role: 'admin', approval: null },
    { id: 'u2', name: 'Sam', email: 'sam@example.com', role: 'member', approval: null },
  ],
  invites: [
    { id: 'i1', email: 'kim@example.com', role: 'member', expiresAt: '2026-10-26T12:00:00Z' },
  ],
  connectors: [
    {
      id: 'google',
      displayName: 'Google',
      noun: 'client',
      saved: [{ label: 'Client ID', value: 'test.apps.googleusercontent.com' }],
      brokered: false,
      services: [
        { slug: 'google_gmail', name: 'Gmail', on: true },
        { slug: 'google_calendar', name: 'Google Calendar', on: false },
      ],
      expires: null,
    },
  ],
  signIn: {
    oidc: null,
    available: false,
    google: null,
    apple: null,
    password: true,
    assistants: { registration: false, trusted: ['claude.ai', 'chatgpt.com'], trustedOnly: false },
  },
  mailVia: null,
  mailFrom: null,
  federation: null,
  centralName: 'Embassys',
  portalUrl: 'https://central.embassys.ai/portal',
  federationKey: false,
  federationSettings: null,
  listed: null,
  contact: null,
  contactFallback: 'olive@example.com',
  privacyUrl: null,
  termsUrl: null,
  signInLinks: false,
  emailCodes: false,
  emailSignUp: 'invite',
  writeReviewMinutes: 1440,
  customConnectors: 'off',
  agentQuestions: false,
  autoApproval: false,
  limits: {
    values: {
      toolCallsPerMinute: 300,
      toolCallsPerHour: 10000,
      newPeoplePerDay: 20,
      newPeoplePerWeek: 100,
      waitsPerMinute: 10,
      serverWaitsPerMinute: 10,
      serverCallsPerMinute: 1000,
      serverPersonCallsPerMinute: 300,
      guestEmailsPerDay: 5,
      webhookTestsPerHour: 60,
      requestEmailsPerAskerPerHour: 5,
      pushesPerAskerPerHour: 20,
    },
    defaults: {
      toolCallsPerMinute: 300,
      toolCallsPerHour: 10000,
      newPeoplePerDay: 20,
      newPeoplePerWeek: 100,
      waitsPerMinute: 10,
      serverWaitsPerMinute: 10,
      serverCallsPerMinute: 1000,
      serverPersonCallsPerMinute: 300,
      guestEmailsPerDay: 5,
      webhookTestsPerHour: 60,
      requestEmailsPerAskerPerHour: 5,
      pushesPerAskerPerHour: 20,
    },
    ownLimiter: false,
  },
  rotation: 'none',
  updates: { running: '0.8.0', latest: '0.8.0', minimum: null, state: 'current', action: null },
};
const step = (id: string, title: string, link: GuideData['steps'][number]['link']) => ({
  id,
  title,
  text: [`${title} in {project}.`],
  link,
  copy: [],
  command: null,
  picture: null,
  problems: [],
});
const GUIDE: GuideData = {
  connector: { id: 'google', displayName: 'Google' },
  intro: ['Once for the whole server.'],
  afterwards: ['People connect their own accounts.'],
  project: {
    label: 'Project ID',
    pattern: '[a-z][a-z0-9-]{5,29}',
    suggestion: 'embassy-{random}',
    value: 'embassy-abc123',
    saved: false,
  },
  steps: [
    step('project', 'Create a project', {
      label: 'Open the console',
      url: 'https://console.example/create?project={project}',
    }),
    step('client', 'Create the client', null),
  ],
  noun: 'client',
  fields: [
    { name: 'clientId', label: 'Client ID', secret: false, value: null },
    { name: 'clientSecret', label: 'Client secret', secret: true, value: null },
  ],
  saved: false,
  connected: 0,
  check: true,
};
const SIGN_IN_SETUP: SignInSetup = {
  serverName: 'Family',
  redirectUri: `${ORIGIN}/api/auth/callback/oidc`,
  signInUrl: `${ORIGIN}/app/login`,
  defaultScopes: ['openid', 'email', 'profile'],
  oidc: null,
  available: false,
  google: null,
  apple: null,
  socialRedirectUris: {
    google: `${ORIGIN}/api/auth/callback/google`,
    apple: `${ORIGIN}/api/auth/callback/apple`,
  },
  password: true,
  linked: false,
  linkedWith: [],
};
/** Whether the signed-in person is one of the server's admins. */
let isAdmin = true;

/** A connector in the developer portal (D212), as its developer sees it. */
const DEV_CONNECTOR = {
  id: '@olive/tasks',
  title: 'Tasks',
  maker: { name: 'Olive Owner', username: 'olive' },
  mine: true,
  live: '1.0.0',
  updated_at: '2026-11-08T10:00:00Z',
  tool_count: 1,
  served: true,
  suspended: null,
  versions: [{ version: '1.0.0', published_at: '2026-11-08T10:00:00Z' }],
  apis: [
    {
      name: 'tasks',
      url: 'https://docs.example/tasks.json',
      servers: ['https://api.tasks.example'],
      operations: ['tasks', 'user'],
      headers: {},
      read_only: [],
    },
  ],
  sign_in: {
    type: 'oauth2',
    authorize_url: 'https://tasks.example/oauth/authorize',
    token_url: 'https://api.tasks.example/oauth/token',
    scopes: ['data:read_write'],
    client_auth: 'body',
    identify: { call: 'tasks.user', subject: 'response.id', label: 'response.email' },
  },
  redirect_uri: `${ORIGIN}/v1/connections/%40olive%2Ftasks/callback`,
  rules: 'tools:\n  - name: list_tasks\n',
  file: null,
  tools: [
    {
      action: '@olive/tasks.list_tasks',
      title: 'List tasks',
      effect: 'read',
      description: 'Lists the open tasks.',
    },
  ],
  client_id: 'tasks-client',
};
/** An API key connector of yours (D224), whose API sends a header on every call. */
const KEY_CONNECTOR = {
  ...DEV_CONNECTOR,
  id: '@olive/cf-dns',
  title: 'Cloudflare DNS',
  apis: [
    {
      name: 'cloudflare',
      url: null,
      servers: ['https://api.cloudflare.com'],
      operations: ['verify_token', 'list_zones'],
      headers: { 'X-Client': 'embassy' },
      read_only: ['verify_token'],
    },
  ],
  sign_in: {
    type: 'api_key',
    label: 'Cloudflare API token',
    help: 'In Cloudflare: My Profile, API Tokens, Create Token.',
    send: { in: 'header', name: 'Authorization', value: "'Bearer ' + key" },
    identify: {
      call: 'cloudflare.verify_token',
      subject: 'response.result.id',
      label: 'response.result.id',
    },
  },
  redirect_uri: `${ORIGIN}/v1/connections/%40olive%2Fcf-dns/callback`,
  client_id: undefined,
};
const SIGNED_OUT = {
  error: 'unauthenticated',
  reason: 'no_credentials',
  message: 'Sign in to continue.',
  trace_id: 't',
};

/** Whether the stub is a new server, before its first admin: only its sign-in answer, else 503. */
let notSetUp = false;
const NOT_SET_UP = {
  error: 'unavailable',
  reason: 'not_set_up',
  message: 'This server is not set up yet. Open /setup.',
  trace_id: 't',
};

/** The stubbed API, as the server's own handler or over the network. */
function answer(path: string, signedOut: boolean): Response {
  const pathname = path.split('?')[0]!;
  if (notSetUp)
    return pathname === '/app/api/sign-in'
      ? Response.json({ setup: true, sign_in_links: false, password: true, public_url: ORIGIN })
      : Response.json(NOT_SET_UP, { status: 503 });
  if (signedOut && pathname.startsWith('/v1/')) return Response.json(SIGNED_OUT, { status: 401 });
  // A list read for one side (`?role=owner` or `requester`), when a test stubs that side.
  const role = new URLSearchParams(path.split('?')[1] ?? '').get('role');
  if (role && API[`${pathname}?role=${role}`] !== undefined)
    return Response.json(API[`${pathname}?role=${role}`], { headers: { 'x-total-count': '0' } });
  if (signedOut && pathname === '/app/api/setup') return Response.json(SIGNED_OUT, { status: 401 });
  if (pathname === '/app/api/setup')
    return Response.json({ ...(API[pathname] as object), admin: isAdmin });
  if (pathname === '/v1/admin') return Response.json(ADMIN);
  // A test's own portal state, when it sets one.
  if (pathname.startsWith('/v1/dev/connectors') && API[pathname] !== undefined)
    return Response.json(API[pathname]);
  if (pathname === '/v1/dev/connectors')
    return Response.json(
      [DEV_CONNECTOR].map((one) => {
        const listed: Record<string, unknown> = { ...one };
        delete listed.tools;
        return listed;
      }),
    );
  if (pathname === '/v1/dev/connectors/%40olive%2Ftasks') return Response.json(DEV_CONNECTOR);
  // Someone else's connector is not found (D233).
  if (pathname === '/v1/dev/connectors/%40sam%2Fecho')
    return Response.json(
      { error: 'not_found', reason: 'not_found', message: 'Not found.', trace_id: 't' },
      { status: 404 },
    );
  if (pathname === '/v1/dev/connectors/%40olive%2Fcf-dns') return Response.json(KEY_CONNECTOR);
  if (pathname === '/v1/admin/connectors/google') return Response.json(GUIDE);
  if (pathname === '/v1/admin/sign-in') return Response.json(SIGN_IN_SETUP);
  if (pathname === '/app/api/invites/gone')
    return Response.json({ message: 'This invitation has expired.' }, { status: 404 });
  return Response.json(API[pathname] ?? [], { headers: { 'x-total-count': '0' } });
}

/** A page from the app as the server renders it, recording what it read as the visitor. */
function render(url: string, init: RequestInit, asked: string[], signedOut = false) {
  return web.render(new Request(url, init), {
    nonce: 'n0nce',
    api: async (path, call) => {
      asked.push(`SERVER ${call.method ?? 'GET'} ${path.split('?')[0]}`);
      return answer(path, signedOut);
    },
  });
}

/** What the pages sent, newest last. */
const posted: { path: string; body: Record<string, unknown> }[] = [];

let browser: Browser;
beforeAll(async () => {
  const executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(() => browser?.close());

async function serve(route: Route, asked: string[], session: { signedOut: boolean }) {
  const { signedOut } = session;
  const request = route.request();
  const url = new URL(request.url());
  // The phone sign-in's return is the server's own route, not a page of the app.
  const own = url.pathname.startsWith('/app/api/') || url.pathname === '/app/mobile/return';
  if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
    if (!own) {
      const response = await render(
        url.href,
        { method: request.method(), headers: request.headers() },
        asked,
        signedOut,
      );
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    }
  }
  const script = CLIENT[url.pathname];
  if (script !== undefined) return route.fulfill({ contentType: 'text/javascript', body: script });
  const asset = ASSETS[url.pathname];
  if (asset)
    return route.fulfill({
      contentType: asset.type,
      body: asset.base64 ? Buffer.from(asset.body, 'base64') : asset.body,
    });
  asked.push(`${request.method()} ${url.pathname}`);
  if (request.method() === 'PATCH' || request.method() === 'PUT')
    posted.push({ path: url.pathname, body: request.postDataJSON() as Record<string, unknown> });
  if (request.method() === 'POST') {
    const body = request.postDataJSON() as Record<string, unknown>;
    posted.push({ path: url.pathname, body });
    // A provider's consent page, which the test sends straight back.
    if (url.pathname === '/v1/connections/start')
      return route.fulfill({
        json: {
          authorization_url: `https://provider.test/authorize?slug=${String(body.connector_slug)}`,
        },
      });
    if (url.pathname === '/v1/dev/form/check' && (body.rules as string).includes('maybe'))
      return route.fulfill({
        status: 422,
        json: {
          error: 'unprocessable',
          reason: 'connector_invalid',
          message: '1 problem in the connector.',
          details: {
            problems: [
              { path: '/rules/tools/0/effect', line: 5, message: 'must be read or write' },
            ],
          },
        },
      });
    if (url.pathname === '/v1/dev/form/check')
      return route.fulfill({
        json: { id: '@olive/notes', version: '1.0.0', redirect_uri: '', tools: [{ action: 'a' }] },
      });
    if (url.pathname === '/v1/dev/form/save' && body.sign_in === 'api_key')
      return route.fulfill({ json: { id: '@olive/cf-dns', version: '1.0.0' } });
    // A report reaches central, and blocks too when asked (D144).
    if (url.pathname === '/v1/reports')
      return route.fulfill({
        status: 202,
        json: { report_id: 'r1', duplicate: false, blocked: body.block === true },
      });
    if (url.pathname === '/v1/connections/key')
      return route.fulfill({ json: { id: 'conn-7', label: 'Cloudflare token 7' } });
    // A request's preview: the test's own answer for it, or for one account's, when it has one (D261).
    if (url.pathname.endsWith('/preview')) {
      const stub = API[url.pathname + url.search] ?? API[url.pathname];
      if (stub !== undefined) return route.fulfill({ json: stub });
    }
    // A question decided: the test's own answer for it (D259).
    if (url.pathname.startsWith('/v1/questions/') && API[url.pathname] !== undefined)
      return route.fulfill({ json: API[url.pathname] });
    if (url.pathname === '/v1/dev/form/save')
      return route.fulfill({ json: { id: '@olive/notes', version: '1.0.0' } });
    if (url.pathname === '/v1/connections/%40olive%2Ftasks/start')
      return route.fulfill({
        json: { authorization_url: 'https://provider.test/authorize?connector=tasks' },
      });
    if (url.pathname === '/v1/admin/invites')
      return route.fulfill({
        json: { link: { label: 'Send this link.', url: `${ORIGIN}/app/invite/new` } },
      });
    if (url.pathname === '/v1/admin/sign-in')
      return route.fulfill({
        json: { notice: 'Saved. Now sign in with Acme yourself to check it.' },
      });
    if (url.pathname === '/v1/admin/connectors/google')
      return route.fulfill({
        status: 400,
        json: {
          error: 'invalid_request',
          reason: 'invalid_client',
          message: 'The client ID must end in .apps.googleusercontent.com.',
          details: { redo: 'client' },
        },
      });
    // Signing out: the restarted sign-in an assistant's consent page asked for, else the page.
    if (url.pathname === '/auth/logout')
      return route.fulfill({
        json: {
          logout_url:
            typeof body.oauth_query === 'string'
              ? `/app/login?${body.oauth_query}&signed_out=1`
              : '/app/login?signed_out=1',
        },
      });
    // Better Auth answers where to go next, signed in from then on.
    if (url.pathname.startsWith('/api/auth/sign-in/')) session.signedOut = false;
    const next = url.pathname === '/api/auth/sign-in/email' ? body.callbackURL : '/app/home';
    return route.fulfill({ json: { url: `${ORIGIN}${String(next)}`, redirect: true } });
  }
  const response = answer(url.pathname + url.search, signedOut);
  return route.fulfill({
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  });
}

async function open(path: string, theme: 'light' | 'dark', signedOut = false, width = 1280) {
  const context = await browser.newContext({
    colorScheme: theme,
    viewport: { width, height: 900 },
    // Not the server's: the page must start without a mismatch wherever the visitor is.
    locale: 'de-DE',
    timezoneId: 'Pacific/Auckland',
  });
  const page: Page = await context.newPage();
  const errors: string[] = [];
  const asked: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const session = { signedOut };
  await page.route(`${ORIGIN}/**`, (route) => serve(route, asked, session));
  await page.goto(`${ORIGIN}${path}`);
  return { page, errors, asked, close: () => context.close() };
}

/** With EMBASSY_SCREENSHOTS set, a place in both themes, wide and on a phone, for review. */
async function shots(name: string, path: string) {
  const dir = process.env.EMBASSY_SCREENSHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390]) {
      const app = await open(path, theme, false, width);
      try {
        await app.page.waitForLoadState('networkidle');
        await app.page.waitForTimeout(400);
        await app.page.screenshot({ path: `${dir}/${name}-${theme}-${width}.png`, fullPage: true });
      } finally {
        await app.close();
      }
    }
}

describe('the build', () => {
  test('is built from start/ and app/', async () => {
    // Built in its own process, as `pnpm build` builds it.
    await expect(
      promisify(execFile)(
        process.execPath,
        [new URL('../scripts/build.ts', import.meta.url).pathname, '--check'],
        { maxBuffer: 16 * 1024 * 1024 },
      ),
    ).resolves.toBeDefined();
  });
});

describe('the app at /app', () => {
  test('on a phone, has its places in a bar at the bottom that stays put while you scroll', async () => {
    const { page, errors, close } = await open('/app/home', 'light', false, 390);
    try {
      const bar = page.getByRole('navigation', { name: 'Places' });
      await bar.getByRole('link', { name: 'People' }).waitFor();
      expect(await page.getByRole('navigation', { name: 'Main navigation' }).isVisible()).toBe(
        false,
      );
      // A long page, to scroll.
      await page.evaluate(() => (document.body.style.minHeight = '3000px'));
      const at = () => bar.evaluate((el) => el.getBoundingClientRect().bottom);
      const before = await at();
      await page.mouse.wheel(0, 600);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
      expect(await at()).toBe(before);
      expect(await bar.isVisible()).toBe(true);
      await bar.getByRole('link', { name: 'People' }).click();
      await page.waitForURL(`${ORIGIN}/app/people`);
      expect(await bar.getByRole('link', { name: 'People' }).getAttribute('aria-current')).toBe(
        'page',
      );
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  test('renders the SPA shell with CSP nonce, stylesheet and title, and hydrates the person in the browser', async () => {
    const response = await render(`${ORIGIN}/app/home`, {}, []);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain("script-src 'self' 'nonce-n0nce'");
    expect(csp).not.toContain('unsafe-inline');
    const html = await response.text();
    expect(html).toContain('<title>Family</title>');
    expect(html).toMatch(/href="\/assets\/app\/app\.[0-9A-Fa-f]+\.css"/);
    expect(html).toContain('nonce="n0nce"');
    expect(html).not.toMatch(/\sstyle="/);
    const app = await open('/app/home', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      expect(await app.page.locator('[aria-label="Server: Family"]').count()).toBe(1);
      expect(await app.page.locator('[title="Family, embassy.test"]').count()).toBe(1);
      expect(await app.page.locator('.srv-name').textContent()).toBe('Family');
      expect(await app.page.locator('.wm-svg').count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('redirects signed-out visitors from workspace routes without reading workspace lists', async () => {
    const asked: string[] = [];
    const response = await render(`${ORIGIN}/app/home`, {}, asked, true);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/auth/login?return_to=%2Fapp%2Fhome');
    expect(asked).not.toContain('SERVER GET /v1/access');
  });

  test('sends old and unknown addresses to the place they show', async () => {
    const to = async (path: string) =>
      (await render(`${ORIGIN}${path}`, {}, [])).headers.get('location');
    expect(await to('/app/')).toBe('/app/home');
    expect(await to('/app/embassies?tab=shared')).toBe('/app/people');
    // You share and Shared with you are People now (D184).
    expect(await to('/app/you-share')).toBe('/app/people');
    expect(await to('/app/shared')).toBe('/app/people?side=theirs');
    expect(await to('/app/nowhere')).toBe('/app/home');
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`opens Home in ${theme} mode, then moves between places in the browser`, async () => {
      const app = await open('/app/home', theme);
      try {
        await app.page.waitForLoadState('networkidle');
        await mkdir('test-results/app', { recursive: true });
        await writeFile(`test-results/app/home-${theme}.png`, await app.page.screenshot());
        expect(app.errors).toEqual([]);
        expect(app.asked).toContain('SERVER GET /v1/me');
        expect(await app.page.getByText('Error details').count()).toBe(0);
        expect(await app.page.locator('header.topbar').count()).toBe(1);
        // A place opens in the page, without the server rendering it again.
        const rendered = app.asked.filter((a) => a === 'SERVER GET /v1/me').length;
        await app.page.locator('header.topbar').getByRole('link', { name: 'Activity' }).click();
        await app.page.waitForURL(`${ORIGIN}/app/activity`);
        await app.page.waitForLoadState('networkidle');
        expect(app.asked.filter((a) => a === 'SERVER GET /v1/me').length).toBe(rendered);
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
    });
  }

  test('opens Agents and shows credentials and registered agent clients', async () => {
    const app = await open('/app/agents', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      expect(app.asked).toContain('GET /v1/credentials');
      await app.page.getByText('Claude').first().waitFor();
      // A client registered for an agent that asks for a client ID, under the address (D265).
      const client = app.page.locator('[data-agent-client="notebook-agent-client"]');
      expect(await client.textContent()).toContain(
        'If Notebook agent asks for a client ID, use this one.',
      );
      expect(await client.locator('code').textContent()).toBe('notebook-agent-client');
      await client.getByRole('button', { name: 'Copy client ID' }).waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('puts People beside a person on a wide screen, and one or the other on a phone (D186)', async () => {
    for (const [width, list, pane] of [
      [1440, true, true],
      [390, true, false],
    ] as const) {
      const app = await open('/app/people', 'light', false, width);
      try {
        await app.page.getByRole('heading', { name: 'People', exact: true }).waitFor();
        expect(await app.page.locator('.pp-col').isVisible()).toBe(list);
        expect(await app.page.getByText('Choose someone').isVisible()).toBe(pane);
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
    }
  });

  test('puts Home beside what waits, and the next one after deciding, on a wide screen (D254)', async () => {
    const asker = (id: string, who: { handle: string; name: string }) => ({
      id,
      handle: who.handle,
      display_name: who.name,
      avatar_url: null,
      target: `user:${id}`,
    });
    const request = (id: string, who: ReturnType<typeof asker>, expires: string) => ({
      id,
      status: 'pending',
      purpose: 'Plan the week',
      params: {},
      template_ref: 'calendar.read@1',
      template_name: 'Read calendar',
      connector_slug: 'google_calendar',
      connector_display_name: 'Google Calendar',
      requested_validity_days: 30,
      requested_data_window: null,
      requester: who,
      owner: { ...ME, target: 'user:u1' },
      expires_at: expires,
      decided_at: null,
      decision_note: null,
      grant_id: null,
      created_at: '2026-11-15T00:00:00Z',
    });
    const soon = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const later = new Date(Date.now() + 5 * 86_400_000).toISOString();
    API['/v1/requests?role=owner'] = [
      request('r2', asker('p2', people.riley), later),
      request('r1', asker('p1', people.noor), soon),
    ];
    try {
      // Wide: Home and the soonest request side by side, its row marked.
      let app = await open('/app/home', 'light', false, 1440);
      try {
        const pane = app.page.locator('.home-split .split-pane');
        await pane
          .getByRole('button', { name: 'Refuse', exact: true })
          .waitFor({ timeout: 10_000 });
        expect(await app.page.locator('.home-split .split-col .home2').isVisible()).toBe(true);
        expect(
          await app.page.locator('[data-waiting="r1"] .hrow').getAttribute('aria-current'),
        ).toBe('true');
        expect(
          await app.page.locator('[data-waiting="r2"] .hrow').getAttribute('aria-current'),
        ).toBeNull();
        // Another row opens beside Home, at its own address.
        await app.page.locator('[data-waiting="r2"] .hrow').click();
        await app.page.waitForURL(`${ORIGIN}/app/requests/r2`);
        expect(await app.page.locator('.home-split .split-col .home2').isVisible()).toBe(true);
        await expect
          .poll(() => app.page.locator('[data-waiting="r2"] .hrow').getAttribute('aria-current'))
          .toBe('true');
        // Deciding goes back to Home, with the next one beside it.
        await pane.getByRole('button', { name: 'Refuse', exact: true }).click();
        await app.page.waitForURL(`${ORIGIN}/app/home`);
        await expect.poll(() => app.page.locator('[data-waiting="r2"]').count()).toBe(0);
        await expect
          .poll(() => app.page.locator('[data-waiting="r1"] .hrow').getAttribute('aria-current'))
          .toBe('true');
        expect(posted.at(-1)?.path).toBe('/v1/requests/r2/deny');
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
      // On a phone: Home alone, and a request alone at its address.
      app = await open('/app/home', 'light', false, 390);
      try {
        await app.page.locator('[data-waiting="r1"]').waitFor({ timeout: 10_000 });
        expect(await app.page.locator('.home-split .split-pane').count()).toBe(0);
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
      app = await open('/app/requests/r2', 'light', false, 390);
      try {
        await app.page
          .locator('.home-split .split-pane')
          .getByRole('button', { name: 'Refuse', exact: true })
          .waitFor({ timeout: 10_000 });
        expect(await app.page.locator('.home-split .split-col').isVisible()).toBe(false);
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
      await shots('home-beside', '/app/home');
    } finally {
      delete API['/v1/requests?role=owner'];
    }
    // With nothing waiting, Home alone on a wide screen too.
    const app = await open('/app/home', 'light', false, 1440);
    try {
      await app.page.getByRole('heading', { name: 'Home' }).first().waitFor();
      expect(await app.page.locator('.home-split.alone').count()).toBe(1);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('puts Activity beside a use on a wide screen, keeping the list as uses open (D254)', async () => {
    const entry = (trace: string, minutesAgo: number) => ({
      occurred_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      grant_id: 'g1',
      subject_kind: 'user',
      action: 'query',
      outcome: 'ok',
      denial_reason: null,
      records_returned: 2,
      fields_returned: [],
      trace_id: trace,
      requester: { id: 'u2', display_name: people.noor.name },
      connector_slug: 'google_calendar',
    });
    API['/v1/access-log'] = [entry('t-new', 5), entry('t-old', 50)];
    try {
      const app = await open('/app/activity', 'light', false, 1440);
      try {
        const rows = app.page.locator('.activity-split .split-col .uses2 .hrow');
        await rows.first().waitFor({ timeout: 10_000 });
        // The newest use beside the list, its row marked.
        await expect.poll(() => rows.first().getAttribute('aria-current')).toBe('true');
        await app.page.locator('.activity-split .split-pane .entry-page').waitFor();
        // Another use opens beside the list, which stays.
        await rows.first().evaluate((e) => e.setAttribute('data-kept', ''));
        await rows.nth(1).click();
        await app.page.waitForURL(/\/app\/activity\/t-old/);
        await expect.poll(() => rows.count()).toBe(2);
        // The same rows, unfiltered: the use's address does not filter the list.
        expect(await app.page.locator('.activity-split .split-col .hrow[data-kept]').count()).toBe(
          1,
        );
        expect(await app.page.locator('.activity-split [data-filter]').count()).toBe(0);
        await expect.poll(() => rows.nth(1).getAttribute('aria-current')).toBe('true');
        expect(await rows.first().getAttribute('aria-current')).toBeNull();
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
      const phone = await open('/app/activity', 'light', false, 390);
      try {
        await phone.page.locator('.uses2 .hrow').first().waitFor({ timeout: 10_000 });
        expect(await phone.page.locator('.activity-split .split-pane').isVisible()).toBe(false);
        expect(phone.errors).toEqual([]);
      } finally {
        await phone.close();
      }
      await shots('activity-beside', '/app/activity');
    } finally {
      delete API['/v1/access-log'];
    }
  });

  test('shows each side as You share and They share, and who you no longer share with at the foot', async () => {
    const someone = (id: string, name: string) => ({
      id,
      handle: name.toLowerCase(),
      display_name: name,
      avatar_url: null,
      target: `user:${id}`,
    });
    const me = { ...ME, target: 'user:u1' };
    const grant = (
      id: string,
      other: ReturnType<typeof someone>,
      dir: 'out' | 'in',
      status: string,
      connector = 'google_calendar',
      template = 'calendar.read@1',
    ) => ({
      grant_id: id,
      status,
      template,
      template_name: 'Read',
      connector,
      connection_ids: [],
      purpose: '',
      owner: dir === 'out' ? me : other,
      requester: dir === 'out' ? other : me,
      nickname: null,
      params: {},
      returned_fields: [],
      valid_from: '2026-10-01T00:00:00Z',
      valid_until: status === 'expired' ? '2026-10-20T00:00:00Z' : null,
      revoked_at: status === 'revoked' ? '2026-10-15T00:00:00Z' : null,
      review_requirements: { before_release: false },
    });
    const [kit, wren, odo, pia, lux] = [
      someone('p1', 'Kit Marlow'),
      someone('p2', 'Wren Ito'),
      someone('p3', 'Odo Brandt'),
      someone('p4', 'Pia Solberg'),
      someone('p5', 'Lux Varga'),
    ];
    API['/v1/access?role=owner'] = {
      role: 'owner',
      grants: [
        grant('g1', kit, 'out', 'active'),
        grant('g2', wren, 'out', 'revoked', 'google_gmail', 'email.query@1'),
        grant('g3', odo, 'out', 'expired'),
        grant('g4', odo, 'out', 'expired', 'google_gmail', 'email.query@1'),
      ],
      saved_links: [],
      next_cursor: null,
    };
    API['/v1/access?role=requester'] = {
      role: 'requester',
      grants: [
        grant('g5', pia, 'in', 'active', 'google_gmail', 'email.query@1'),
        grant('g6', wren, 'in', 'active'),
      ],
      saved_links: [],
      next_cursor: null,
    };
    API['/v1/requests?role=owner'] = [
      {
        id: 'r1',
        status: 'pending',
        purpose: 'Plan the week',
        params: {},
        template_ref: 'calendar.read@1',
        template_name: 'Read calendar',
        connector_slug: 'google_calendar',
        connector_display_name: 'Google Calendar',
        requested_validity_days: 30,
        requested_data_window: null,
        requester: lux,
        owner: me,
        expires_at: '2026-12-01T00:00:00Z',
        decided_at: null,
        decision_note: null,
        grant_id: null,
        created_at: '2026-11-15T00:00:00Z',
      },
    ];
    const shot = process.env.EMBASSY_SCREENSHOTS;
    try {
      for (const theme of ['light', 'dark'] as const) {
        const app = await open('/app/people', theme, false, 1280);
        try {
          const rows = app.page.locator('.pp-row');
          await rows.first().waitFor({ timeout: 10_000 });
          // A to Z, with who you no longer share with behind one row at the foot.
          const names = () =>
            app.page.locator('.pp-list:not(.pp-gone) .pp-row .pp-name b').allInnerTexts();
          expect(await names()).toEqual(['Kit Marlow', 'Lux Varga', 'Pia Solberg', 'Wren Ito']);
          // Wren's revoked side has no line; the side still shared has its words and tiles.
          const wrenRow = app.page.locator('[data-person="p2"]');
          expect(await wrenRow.locator('[data-side="yours"]').count()).toBe(0);
          expect(await wrenRow.locator('[data-side="theirs"] .pp-w').innerText()).toBe(
            'They share',
          );
          expect(await wrenRow.locator('[data-side="theirs"] .pp-tile').count()).toBe(1);
          expect(
            await app.page.locator('[data-person="p1"] [data-side="yours"] .pp-w').innerText(),
          ).toBe('You share');
          // What Lux asks for is a chip that says so and opens the request.
          const asks = app.page.locator('[data-person="p5"] .pp-chip.asks');
          expect(await asks.innerText()).toBe('Asks');
          expect(await asks.getAttribute('href')).toContain('r1');
          // No arrows, no status pills, no dashed tiles.
          expect(await app.page.locator('.pp-st, .pp-dir, .pp-tile.ask').count()).toBe(0);
          const gone = app.page.locator('.pp-gone-btn');
          expect(await gone.innerText()).toContain('1 person you no longer share with');
          expect(await app.page.locator('[data-person="p3"]').count()).toBe(0);
          await gone.click();
          await app.page.locator('[data-person="p3"]').getByText('Nothing shared now').waitFor();
          if (shot) {
            await mkdir(shot, { recursive: true });
            for (const width of [1280, 390]) {
              await app.page.setViewportSize({ width, height: 900 });
              await app.page.waitForTimeout(300);
              await app.page.screenshot({
                path: `${shot}/people-${theme}-${width}.png`,
                fullPage: true,
              });
            }
          }
          expect(app.errors).toEqual([]);
        } finally {
          await app.close();
        }
      }
      for (const [side, order, gone] of [
        ['yours', ['Kit Marlow', 'Lux Varga'], 2],
        ['theirs', ['Pia Solberg', 'Wren Ito'], 0],
      ] as const) {
        const app = await open(`/app/people?side=${side}`, 'light');
        try {
          const rows = app.page.locator('.pp-list:not(.pp-gone) .pp-row');
          await rows.first().waitFor({ timeout: 10_000 });
          expect(await rows.locator('.pp-name b').allInnerTexts()).toEqual(order);
          expect(await app.page.locator('.pp-gone-btn').count()).toBe(gone ? 1 : 0);
          if (gone)
            expect(await app.page.locator('.pp-gone-btn').getAttribute('data-gone')).toBe(
              String(gone),
            );
          // The switch says which way, as the rows do.
          await app.page.getByRole('button', { name: 'You share', exact: true }).waitFor();
          await app.page.getByRole('button', { name: 'They share', exact: true }).waitFor();
          expect(app.errors).toEqual([]);
        } finally {
          await app.close();
        }
      }
    } finally {
      delete API['/v1/access?role=owner'];
      delete API['/v1/access?role=requester'];
      delete API['/v1/requests?role=owner'];
    }
  });

  test('reconnects every disconnected service of an account in turn', async () => {
    const google = (slug: string, kind: string, name: string) => ({
      slug,
      kind,
      provider: 'google',
      display_name: name,
      availability: 'available',
      platforms: ['web'],
      connect: 'oauth' as const,
    });
    const connectors = [
      google('google_docs', 'document', 'Google Docs'),
      google('google_gmail', 'email', 'Gmail'),
      google('google_calendar', 'calendar', 'Google Calendar'),
    ];
    const setup = API['/app/api/setup'];
    API['/app/api/setup'] = {
      ...(setup as object),
      callback_url: `${ORIGIN}/app/connections/callback`,
      connectors: connectors.map((c) => ({ ...c, backend: 'composio.sessions' })),
      definitions: { version: '1', kinds: [], capabilities: [], connectors, contracts: {} },
    };
    API['/v1/connections'] = connectors.map((c, i) => ({
      id: `a${i}`,
      connector_slug: c.slug,
      connector_display_name: c.display_name,
      external_account_label: 'olive@gmail.com',
      status: 'revoked',
      created_at: '2026-10-01T00:00:00Z',
    }));
    const app = await open('/app/connections/accounts/a0', 'light');
    // Finishing takes a moment, as on a real server: by then the router has
    // moved to Connectors and the callback page is gone.
    await app.page.route(`${ORIGIN}/v1/connections/composio/callback*`, async (route) => {
      await new Promise((done) => setTimeout(done, 800));
      await route.fulfill({ json: { id: 'a0' } });
    });
    // The provider says yes at once and sends the browser back to the app.
    await app.page.route('https://provider.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<script>location.replace(${JSON.stringify(`${ORIGIN}/app/connections/callback?session_uri=s`)})</script>`,
      }),
    );
    try {
      await app.page.locator('[data-account-reconnect]').click();
      await app.page.getByRole('dialog').getByRole('button', { name: 'Reconnect' }).click();
      const started = () =>
        posted.filter((p) => p.path === '/v1/connections/start').map((p) => p.body.connector_slug);
      await expect
        .poll(started, { timeout: 15_000 })
        .toEqual(['google_docs', 'google_gmail', 'google_calendar']);
      await app.page.getByText('Account connected.').waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      API['/app/api/setup'] = setup;
      delete API['/v1/connections'];
      await app.close();
    }
  });

  test('leaves an account you disconnected off Connectors and Home (D235)', async () => {
    const account = (id: string, slug: string, label: string, status: string, cleanup = false) => ({
      id,
      connector_slug: slug,
      connector_display_name: slug,
      external_account_label: label,
      status,
      cleanup_pending: cleanup,
      created_at: '2026-10-01T00:00:00Z',
    });
    API['/v1/connections'] = [
      account('k1', 'google_gmail', people.kai.email, 'connected'),
      account('k2', 'google_calendar', people.kai.email, 'revoked'),
      account('d1', 'google_gmail', people.noor.email, 'revoked'),
      account('d2', 'google_calendar', people.noor.email, 'revoked'),
      account('p1', 'google_docs', people.ada.email, 'revoked', true),
    ];
    const app = await open('/app/connections', 'light');
    try {
      const list = app.page.locator('[data-connectors]');
      await list.getByText(people.kai.email).first().waitFor();
      // Still being cleaned up at the provider: listed, so Retry cleanup can be reached.
      await list.getByText(people.ada.email).first().waitFor();
      expect(await list.getByText(people.noor.email).count()).toBe(0);
      await app.page.goto(`${ORIGIN}/app/home`);
      const home = app.page.locator('section[aria-labelledby="h-accounts"]');
      await home.getByText(people.kai.email).first().waitFor();
      expect(await home.getByText(people.noor.email).count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/connections'];
      await app.close();
    }
  });

  test('keeps a filter in the address, and finishes a connection the provider refused', async () => {
    const app = await open('/app/people?side=theirs', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      expect(new URL(app.page.url()).search).toBe('?side=theirs');
      await app.page.goto(`${ORIGIN}/app/connections/callback?error=access_denied`);
      await app.page.waitForURL(`${ORIGIN}/app/connections`);
      await app.page.getByText('The provider did not complete authorization').waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('has no switch for your own agents: each agent is set on its page, tool by tool (D263)', async () => {
    const app = await open('/app/account', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Your account', exact: true }).waitFor();
      expect(await app.page.getByLabel('Ask before my agents use my data').count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('shows a result to check at once, and sends it (D176)', async () => {
    API['/v1/reviews'] = [
      {
        review_id: 'rv1',
        template: 'calendar.read@1',
        effect: 'read',
        expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
        grant_id: 'g1',
        purpose: null,
        requester: { id: 'u2', handle: 'sam', display_name: 'Sam' },
        account: 'olive@example.com',
        connector_slug: 'google_calendar',
      },
    ];
    API['/v1/reviews/rv1'] = {
      review_id: 'rv1',
      template: 'calendar.read@1',
      effect: 'read',
      status: 'pending',
      expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      content: {
        records: [{ title: 'Dentist', start: '2026-11-11T18:00:00Z', end: '2026-11-11T19:00:00Z' }],
      },
      bindings: {},
      account: 'olive@example.com',
      attachment_download: false,
      deferred_details: null,
    };
    const app = await open('/app/reviews/rv1', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Sam is waiting for your events' }).waitFor();
      await app.page.getByText('Dentist').waitFor();
      await app.page.getByRole('button', { name: 'Send to Sam' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/reviews/rv1', body: { approve: true } });
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/reviews'];
      delete API['/v1/reviews/rv1'];
      await app.close();
    }
  });

  test('confirms your own agent’s email, saying which tool asked and on which account (D263)', async () => {
    const kai = people.kai;
    API['/v1/reviews'] = [
      {
        review_id: 'rv2',
        template: 'email.send@1',
        effect: 'mutation',
        expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
        grant_id: 'g2',
        purpose: null,
        requester: { id: 'u1', handle: 'olive', display_name: 'Olive Owner' },
        account: kai.email,
        connector_slug: 'google_gmail',
        yours: true,
        assistant: 'Claude',
        assistant_credential_id: 'c1',
        assistant_client_id: 'claude',
        owner: { id: 'u1', handle: 'olive', display_name: 'Olive Owner' },
        asked_because: { tool_id: 'email.send', tool: 'Send email', account: kai.email },
      },
    ];
    API['/v1/reviews/rv2'] = {
      review_id: 'rv2',
      template: 'email.send@1',
      effect: 'mutation',
      status: 'pending',
      expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      content: { to: [people.noor.email], subject: 'Lunch', body: 'See you at one.' },
      bindings: {},
      account: kai.email,
      attachment_download: false,
      deferred_details: null,
    };
    const app = await open('/app/reviews/rv2', 'light');
    try {
      const why = app.page.locator('[data-review-why]');
      await why.waitFor({ timeout: 10_000 });
      expect(await why.innerText()).toContain(
        `Asked because Send email is set to Ask each time on ${kai.email}.`,
      );
      expect(await why.getByRole('link', { name: 'Change' }).getAttribute('href')).toContain(
        '/app/connections/assistants/c1',
      );
      await app.page.getByRole('button', { name: 'Don’t send' }).waitFor();
      // Its own permission is bookkeeping: the account it is from shows instead.
      expect(await app.page.locator('[data-review-from]').innerText()).toContain(kai.email);
      expect(await app.page.locator('[data-review-permission]').count()).toBe(0);
      if (process.env.EMBASSY_SCREENSHOTS)
        await app.page.screenshot({
          path: `${process.env.EMBASSY_SCREENSHOTS}/send-confirm.png`,
          fullPage: true,
        });
      await app.page.getByRole('button', { name: 'Send email', exact: true }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/reviews/rv2', body: { approve: true } });
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/reviews'];
      delete API['/v1/reviews/rv2'];
      await app.close();
    }
  });

  test('lists a question for your agents on Home, and sends it once approved (D259)', async () => {
    const noor = people.noor;
    const maker = { kind: 'company', name: 'OpenAI', domain: 'chatgpt.com' };
    const question = {
      id: 'q1',
      status: 'pending',
      question: 'Is Olive free on Friday afternoon?',
      agent: 'chatgpt',
      self: false,
      asker: { id: 'u3', handle: noor.handle, display_name: noor.name, avatar_url: null },
      asker_agent: {
        name: 'Claude',
        agent_maker: { kind: 'company', name: 'Anthropic', domain: 'claude.ai' },
      },
      owner: { id: 'u1', handle: 'olive', display_name: 'Olive Park', avatar_url: null },
      recipients: [{ credential_id: 'c1', name: 'ChatGPT', agent_maker: maker, answered: false }],
      answers: [],
      created_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
      decided_at: null,
      answered_at: null,
    };
    const setup = API['/app/api/setup'];
    API['/app/api/setup'] = { ...(setup as object), questions: true };
    API['/v1/questions'] = [question];
    API['/v1/questions/q1'] = question;
    API['/v1/questions/q1/approve'] = {
      ...question,
      status: 'sent',
      decided_at: new Date().toISOString(),
    };
    const app = await open('/app/home', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Questions for your agents' }).waitFor();
      await app.page.getByRole('link', { name: /Noor Aziz’s Claude asks your ChatGPT/ }).click();
      await app.page.getByText('“Is Olive free on Friday afternoon?”').first().waitFor();
      await app.page.getByRole('button', { name: 'Send to ChatGPT' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/questions/q1/approve', body: {} });
      await app.page.getByText('Waiting for an answer.', { exact: false }).waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      API['/app/api/setup'] = setup;
      delete API['/v1/questions'];
      delete API['/v1/questions/q1'];
      delete API['/v1/questions/q1/approve'];
      await app.close();
    }
  });

  test('asks for no questions while the server has them off (D260)', async () => {
    const setup = API['/app/api/setup'];
    API['/app/api/setup'] = { ...(setup as object), questions: false };
    const app = await open('/app/home', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Agents', exact: true }).waitFor();
      await app.page.waitForLoadState('networkidle');
      expect(app.asked.filter((call) => call.includes('/v1/questions'))).toEqual([]);
      expect(
        await app.page.getByRole('heading', { name: 'Questions for your agents' }).count(),
      ).toBe(0);
    } finally {
      API['/app/api/setup'] = setup;
      await app.close();
    }
  });

  test('reports the person behind a result to check, naming its permission (D144)', async () => {
    const noor = people.noor;
    API['/v1/reviews'] = [
      {
        review_id: 'rv2',
        template: 'calendar.read@1',
        effect: 'read',
        expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
        grant_id: 'g2',
        purpose: null,
        requester: { id: 'u3', handle: noor.handle, display_name: noor.name },
        account: 'olive@example.com',
        connector_slug: 'google_calendar',
      },
    ];
    API['/v1/reviews/rv2'] = {
      review_id: 'rv2',
      template: 'calendar.read@1',
      effect: 'read',
      status: 'pending',
      expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      content: { records: [] },
      bindings: {},
      account: 'olive@example.com',
      attachment_download: false,
      deferred_details: null,
    };
    const app = await open('/app/reviews/rv2', 'light');
    try {
      await app.page.getByRole('button', { name: `More for ${noor.name}` }).click();
      await app.page.getByRole('menuitem', { name: 'Report Noor' }).click();
      const report = app.page.getByRole('dialog', { name: `Report ${noor.name}` });
      await report.getByRole('checkbox', { name: 'Also block Noor Aziz' }).uncheck();
      posted.length = 0;
      await report.getByRole('button', { name: 'Send report' }).click();
      await expect
        .poll(() => posted.find((p) => p.path === '/v1/reports')?.body)
        .toEqual({ request_id: 'g2', category: 'spam', note: null, block: false });
      // Not blocked: the result still waits on its page.
      await app.page.getByText('Reported Noor Aziz. Thank you.').waitFor();
      expect(app.page.url()).toBe(`${ORIGIN}/app/reviews/rv2`);
      await app.page.getByRole('button', { name: 'Block Noor' }).waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/reviews'];
      delete API['/v1/reviews/rv2'];
      await app.close();
    }
  });

  test('changes your name, and shows who you blocked, from Your account', async () => {
    API['/v1/blocks'] = [{ id: 'b1', handle: 'rex', display_name: 'Rex Vale' }];
    const app = await open('/app/account', 'light');
    try {
      await app.page.getByRole('button', { name: 'Edit name' }).click();
      const dialog = app.page.getByRole('dialog', { name: 'Your name' });
      await dialog.getByLabel('Name').fill('Olive Okafor');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await app.page.getByText('Name changed.').waitFor();
      expect(posted.at(-1)).toEqual({ path: '/v1/me', body: { display_name: 'Olive Okafor' } });
      await app.page.getByRole('button', { name: /Blocked people/ }).click();
      await app.page
        .getByRole('dialog', { name: 'Blocked people' })
        .getByText('Rex Vale')
        .waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/blocks'];
      await app.close();
    }
  });

  test('shows an admin each change central made to the settings until they dismiss it (D161)', async () => {
    API['/v1/admin/notices'] = {
      notices: [
        {
          id: 'n1',
          text: 'This server was changed from the Embassys portal: new people wait for approval. If nobody here did this, tell Embassys.',
          created_at: new Date().toISOString(),
        },
      ],
    };
    const app = await open('/app/home', 'light');
    try {
      const banner = app.page.locator('[data-settings-notices]');
      await banner.getByText('new people wait for approval').waitFor();
      await banner.getByRole('button', { name: 'Dismiss' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/v1/admin/notices/n1/dismiss');
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/admin/notices'];
      await app.close();
    }
  });

  test('names the share link a use came through while it is live (D161)', async () => {
    API['/v1/share-links'] = [
      {
        id: 'l1',
        status: 'active',
        label: 'For the plumber',
        token_prefix: 'abc',
        template_ref: 'calendar.read@1',
        template_name: 'Calendar',
        connector_slug: 'google_calendar',
        connector_display_name: 'Google Calendar',
        params: {},
        returned_fields: [],
        data_window: null,
        rate_limit: {},
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        max_uses: 3,
        use_count: 1,
        last_used_at: new Date().toISOString(),
        revoked_at: null,
        revoke_reason: null,
        created_at: new Date().toISOString(),
      },
    ];
    API['/v1/access-log'] = [
      {
        occurred_at: new Date().toISOString(),
        grant_id: 'g-link',
        subject_kind: 'link',
        share_link_id: 'l1',
        action: 'query',
        outcome: 'ok',
        denial_reason: null,
        records_returned: 2,
        fields_returned: [],
        trace_id: 't-link',
        connector_slug: 'google_calendar',
      },
    ];
    const app = await open('/app/activity?view=every', 'light');
    try {
      // The row in the list; on a wide screen the use beside it says it too (D254).
      await app.page
        .locator('.uses2')
        .getByText('Someone with your link “For the plumber”')
        .waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/share-links'];
      delete API['/v1/access-log'];
      await app.close();
    }
  });

  test('names your own agent by its name on your own data, not just "Your agent"', async () => {
    API['/v1/access-log'] = [
      {
        occurred_at: new Date().toISOString(),
        grant_id: 'g-own',
        subject_kind: 'user',
        action: 'query',
        outcome: 'ok',
        denial_reason: null,
        records_returned: 3,
        fields_returned: [],
        trace_id: 't-own',
        requester: { id: ME.id, handle: ME.handle, display_name: ME.display_name },
        connector_slug: 'google_gmail',
        credential_id: 'c1',
      },
    ];
    const app = await open('/app/activity', 'light');
    try {
      const row = app.page.locator('.uses2 .hrow').first();
      await row.waitFor({ timeout: 10_000 });
      expect(await row.locator('.t1').innerText()).toMatch(/^Claude read 3 emails/);
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/access-log'];
      await app.close();
    }
  });

  test('keeps only the stopped uses with the Stopped chip', async () => {
    const entry = (trace: string, outcome: string) => ({
      occurred_at: new Date().toISOString(),
      grant_id: 'g1',
      subject_kind: 'user',
      action: 'query',
      outcome,
      denial_reason: outcome === 'ok' ? null : 'permission_inactive',
      records_returned: outcome === 'ok' ? 2 : 0,
      fields_returned: [],
      trace_id: trace,
      requester: { id: 'u2', display_name: 'Sam' },
      connector_slug: 'google_calendar',
    });
    API['/v1/access-log'] = [entry('t-ok', 'ok'), entry('t-stop', 'denied_policy')];
    const app = await open('/app/activity', 'light');
    try {
      const rows = app.page.locator('.uses2 .hrow');
      await rows.first().waitFor({ timeout: 10_000 });
      expect(await rows.count()).toBe(2);
      await app.page.getByRole('button', { name: /^Stopped/ }).click();
      await expect.poll(() => rows.count()).toBe(1);
      expect(await rows.first().getAttribute('data-outcome')).toBe('stopped');
      expect(app.errors).toEqual([]);
    } finally {
      delete API['/v1/access-log'];
      await app.close();
    }
  });

  test('sets an agent per account and per person and kind of data from its page (D187)', async () => {
    API['/v1/credentials/c1/data-access'] = {
      own: [
        {
          connection_id: 'p-mail-1',
          kind: 'email',
          kind_name: 'Email',
          label: 'Email · kai@example.com',
          account: 'kai@example.com',
          connector_slug: 'google_gmail',
          state: 'allowed',
          last_used_at: null,
        },
        {
          connection_id: 'p-cal-2',
          kind: 'calendar',
          kind_name: 'Calendar',
          label: 'Calendar · kai@work.com',
          account: 'kai@work.com',
          connector_slug: 'google_calendar',
          state: 'blocked',
          last_used_at: null,
        },
      ],
      shared: [
        {
          owner: { id: 'u2', handle: 'noor', display_name: 'Noor Aziz', avatar_url: null },
          kind: 'email',
          kind_name: 'Email',
          label: 'Noor Aziz · Email',
          state: 'allowed',
          permissions: 2,
          ends_at: null,
          last_used_at: null,
        },
      ],
    };
    const shot = process.env.EMBASSY_SCREENSHOTS;
    try {
      for (const width of [1280, 375]) {
        const app = await open('/app/connections/assistants/c1', 'light', false, width);
        try {
          const work = app.page.getByLabel('Whether Claude may use your calendar on kai@work.com');
          await work.waitFor({ timeout: 10_000 });
          if (shot)
            await app.page.screenshot({ path: `${shot}/agent-page-${width}.png`, fullPage: true });
          expect(await work.inputValue()).toBe('blocked');
          // One row per kind of data on each account, the kind with the account under it.
          const own = app.page.locator('[data-assistant-own] .hrow');
          expect(await own.count()).toBe(2);
          expect(await own.first().innerText()).toContain('kai@example.com');
          // The menu sits on the row's line, at its right, even on a phone.
          const at = () =>
            own.first().evaluate((row) => {
              const box = (el: Element | null) => el!.getBoundingClientRect();
              const r = box(row);
              const m = box(row.querySelector('.pg-state'));
              const w = box(row.querySelector('.t1'));
              return { sameLine: m.top < w.bottom, atRight: r.right - m.right < 40 };
            });
          await expect.poll(at).toEqual({ sameLine: true, atRight: true });
          const shared = app.page.locator('[data-assistant-limits] .hrow');
          expect(await shared.count()).toBe(1);
          expect(await shared.first().innerText()).toContain('Noor Aziz · Email');
          expect(await shared.first().innerText()).toContain('2 permissions');
          expect(await shared.first().locator('a.t1').getAttribute('href')).toContain('/people/u2');
          if (width === 1280) {
            await app.page
              .getByLabel('Whether Claude may use your email on kai@example.com')
              .selectOption('ask');
            await expect
              .poll(
                () =>
                  posted.find((p) => p.path === '/v1/credentials/c1/data-access/own/p-mail-1/email')
                    ?.body,
              )
              .toEqual({ state: 'ask' });
            await app.page
              .getByLabel('Whether Claude may use Noor Aziz’s email')
              .selectOption('blocked');
            await expect
              .poll(
                () =>
                  posted.find((p) => p.path === '/v1/credentials/c1/data-access/shared/u2/email')
                    ?.body,
              )
              .toEqual({ state: 'blocked' });
            // The per-permission menus are gone from this page.
            expect(posted.some((p) => p.path.includes('/assistants/'))).toBe(false);
          }
          expect(app.errors).toEqual([]);
        } finally {
          await app.close();
        }
      }
      // The Agents list says where it is blocked.
      const agents = await open('/app/agents', 'light');
      try {
        const pill = agents.page.locator('[data-credential="c1"] .hdue');
        await pill.waitFor({ timeout: 10_000 });
        expect(await pill.innerText()).toBe('Blocked on Calendar · kai@work.com');
        expect(agents.errors).toEqual([]);
      } finally {
        await agents.close();
      }
    } finally {
      delete API['/v1/credentials/c1/data-access'];
    }
  });

  test('sets each tool for all your agents on a connector, then one agent apart on its page (D263)', async () => {
    const google = (slug: string, kind: string, name: string) => ({
      slug,
      kind,
      provider: 'google',
      display_name: name,
      availability: 'available',
      platforms: ['web'],
      connect: 'oauth' as const,
    });
    const connectors = [
      google('google_gmail', 'email', 'Gmail'),
      google('google_calendar', 'calendar', 'Google Calendar'),
    ];
    const tool = (id: string, label: string, effect: 'read' | 'write', state: string) => ({
      id,
      label,
      effect,
      state,
      default: state === (effect === 'write' ? 'ask' : 'allowed'),
    });
    const setup = API['/app/api/setup'];
    API['/app/api/setup'] = {
      ...(setup as object),
      connectors: connectors.map((c) => ({ ...c, backend: 'composio.sessions' })),
      definitions: { version: '1', kinds: [], capabilities: [], connectors, contracts: {} },
    };
    const account = (id: string, slug: string, name: string) => ({
      id,
      connector_slug: slug,
      connector_display_name: name,
      external_account_label: people.kai.email,
      status: 'connected',
      created_at: '2026-10-01T00:00:00Z',
    });
    API['/v1/connections'] = [
      {
        ...account('k-mail', 'google_gmail', 'Gmail'),
        search_window: {
          from: '-P6M',
          to: null,
          from_date: '2026-05-30',
          to_date: null,
          field: 'received',
        },
        tools: [
          tool('email.read', 'Read emails', 'read', 'allowed'),
          tool('email.send', 'Send email', 'write', 'ask'),
        ],
      },
      {
        ...account('k-cal', 'google_calendar', 'Google Calendar'),
        tools: [
          tool('calendar.events', 'See busy times', 'read', 'allowed'),
          tool('calendar.events:details', 'Read event details', 'read', 'allowed'),
          tool('calendar.write', 'Create events', 'write', 'ask'),
          tool('calendar.update', 'Change or delete events', 'write', 'ask'),
        ],
      },
    ];
    const agentTool = (
      id: string,
      label: string,
      effect: 'read' | 'write',
      state: string,
      defaultState: string,
    ) => ({
      id,
      label,
      effect,
      state,
      default_state: defaultState,
      override: state !== defaultState,
    });
    API['/v1/credentials/c1/tools'] = {
      accounts: [
        {
          account: people.kai.email,
          provider: 'Google',
          kinds: [
            {
              connection_id: 'k-mail',
              kind: 'email',
              kind_name: 'Email',
              connector_slug: 'google_gmail',
              tools: [
                agentTool('email.read', 'Read emails', 'read', 'allowed', 'allowed'),
                agentTool('email.send', 'Send email', 'write', 'ask', 'ask'),
              ],
            },
            {
              connection_id: 'k-cal',
              kind: 'calendar',
              kind_name: 'Calendar',
              connector_slug: 'google_calendar',
              tools: [
                agentTool('calendar.events', 'See busy times', 'read', 'allowed', 'allowed'),
                agentTool(
                  'calendar.events:details',
                  'Read event details',
                  'read',
                  'ask',
                  'allowed',
                ),
                agentTool('calendar.write', 'Create events', 'write', 'ask', 'ask'),
                agentTool('calendar.update', 'Change or delete events', 'write', 'ask', 'ask'),
              ],
            },
          ],
        },
      ],
    };
    const shot = process.env.EMBASSY_SCREENSHOTS;
    try {
      for (const width of [1280, 375]) {
        const app = await open('/app/connections/accounts/k-mail', 'light', false, width);
        try {
          const rows = app.page.locator('[data-tool]');
          await rows.first().waitFor({ timeout: 10_000 });
          // Each kind of data on the account with its tools, a read's time limit on its row.
          expect(await rows.count()).toBe(6);
          expect(await app.page.locator('[data-tools="k-mail"] h2').innerText()).toBe('Email');
          const read = app.page.locator('[data-tool="email.read"]');
          expect(await read.innerText()).toContain('Last 6 months');
          expect(await read.innerText()).toContain('Allowed');
          expect(await app.page.locator('[data-tool="email.send"]').innerText()).toContain(
            'Ask each time',
          );
          await app.page.getByText('Defaults for all your agents, including new ones.').waitFor();
          // What it gives and the time limit have no sections of their own any more.
          expect(
            await app.page.locator('[data-account-services], [data-account-windows]').count(),
          ).toBe(0);
          if (shot)
            await app.page.screenshot({
              path: `${shot}/connector-tools-${width}.png`,
              fullPage: true,
            });
          if (width === 1280) {
            // The time limit is changed from a read's choice.
            await read.click();
            const dialog = app.page.getByRole('dialog');
            await dialog
              .locator('[data-tool-limit]')
              .getByText('Emails received in the last 6 months')
              .waitFor();
            await dialog.getByRole('button', { name: 'Cancel' }).click();
            // Blocked for all your agents; back to a write's own default sends no setting.
            await app.page.locator('[data-tool="email.send"]').click();
            await app.page.getByRole('dialog').getByLabel('Blocked').check();
            await app.page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
            await expect
              .poll(
                () =>
                  posted.find((p) => p.path === '/v1/connections/k-mail/tools/email.send')?.body,
              )
              .toEqual({ state: 'blocked' });
            await app.page.getByText('Send email: Blocked for all your agents.').waitFor();
            await app.page.locator('[data-tool="calendar.write"]').click();
            await app.page.getByRole('dialog').getByLabel('Allowed').check();
            await app.page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
            await expect
              .poll(
                () =>
                  posted.find((p) => p.path === '/v1/connections/k-cal/tools/calendar.write')?.body,
              )
              .toEqual({ state: 'allowed' });
          }
          expect(app.errors).toEqual([]);
        } finally {
          await app.close();
        }
        const agent = await open('/app/connections/assistants/c1', 'light', false, width);
        try {
          const rows = agent.page.locator('[data-agent-tool]');
          await rows.first().waitFor({ timeout: 10_000 });
          // One section per account, its kinds of data inside, and no Shared with you.
          expect(await agent.page.locator('[data-agent-account] h2').innerText()).toBe(
            `Google · ${people.kai.email}`,
          );
          expect(await agent.page.locator('[data-agent-kind] h3').allInnerTexts()).toEqual([
            'Email',
            'Calendar',
          ]);
          expect(await rows.count()).toBe(6);
          expect(await agent.page.locator('[data-assistant-limits]').count()).toBe(0);
          // Its own setting is a pill marked Override; the rest follow the connector.
          const details = agent.page.locator('[data-agent-tool="calendar.events:details"]');
          expect(await details.innerText()).toContain('Override');
          expect(await details.locator('.pg-state.override').count()).toBe(1);
          expect(await agent.page.locator('.pg-state.override').count()).toBe(1);
          if (shot)
            await agent.page.screenshot({
              path: `${shot}/agent-tools-${width}.png`,
              fullPage: true,
            });
          if (width === 1280) {
            const from = posted.length;
            await agent.page
              .getByLabel(`What Claude may do: Send email on ${people.kai.email}`)
              .selectOption('blocked');
            await expect
              .poll(
                () =>
                  posted.find((p) => p.path === '/v1/credentials/c1/tools/k-mail/email.send')?.body,
              )
              .toEqual({ state: 'blocked' });
            // Choosing what all your agents get takes its own setting off.
            await agent.page
              .getByLabel(`What Claude may do: Read event details on ${people.kai.email}`)
              .selectOption('allowed');
            await expect
              .poll(
                () =>
                  posted.find(
                    (p) => p.path === '/v1/credentials/c1/tools/k-cal/calendar.events%3Adetails',
                  )?.body,
              )
              .toEqual({ state: null });
            expect(posted.slice(from).some((p) => p.path.includes('/data-access/'))).toBe(false);
          }
          expect(agent.errors).toEqual([]);
        } finally {
          await agent.close();
        }
      }
    } finally {
      API['/app/api/setup'] = setup;
      delete API['/v1/connections'];
      delete API['/v1/credentials/c1/tools'];
    }
  });

  test('Auto: a tool that offers it can be set to it, Activity names the service, and a review says why it asked (D264)', async () => {
    const tool = (
      id: string,
      label: string,
      effect: 'read' | 'write',
      state: string,
      auto: boolean,
    ) => ({
      id,
      label,
      effect,
      state,
      default: false,
      choices: auto ? ['allowed', 'auto', 'ask', 'blocked'] : ['allowed', 'ask', 'blocked'],
    });
    API['/v1/connections'] = [
      {
        id: 'k-mail',
        connector_slug: 'google_gmail',
        connector_display_name: 'Gmail',
        external_account_label: people.kai.email,
        status: 'connected',
        created_at: '2026-10-01T00:00:00Z',
        tools: [
          tool('email.search', 'Read emails', 'read', 'auto', true),
          tool('email.send', 'Send email', 'write', 'ask', true),
        ],
      },
    ];
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    API['/v1/access-log'] = [
      {
        occurred_at: at,
        grant_id: 'g1',
        subject_kind: 'user',
        action: 'query',
        outcome: 'ok',
        denial_reason: null,
        records_returned: 2,
        fields_returned: [],
        trace_id: 't-auto',
        requester: { id: 'u1', display_name: 'Olive Owner' },
        connector_slug: 'google_gmail',
        connection_id: 'k-mail',
        credential_id: 'c1',
        auto_approval: {
          tool_id: 'email.search',
          tool: 'Read emails',
          note: 'Mail only from people you have emailed',
        },
      },
    ];
    API['/v1/reviews'] = [
      {
        review_id: 'rv-auto',
        template: 'email.send@1',
        effect: 'mutation',
        expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
        grant_id: 'g2',
        purpose: null,
        requester: { id: 'u1', handle: 'olive', display_name: 'Olive Owner' },
        account: people.kai.email,
        connector_slug: 'google_gmail',
        yours: true,
        assistant: 'Claude',
        assistant_credential_id: 'c1',
        assistant_client_id: 'claude',
        owner: { id: 'u1', handle: 'olive', display_name: 'Olive Owner' },
        asked_because: {
          tool_id: 'email.send',
          tool: 'Send email',
          account: people.kai.email,
          note: 'The recipient hasn’t emailed with you before',
        },
      },
    ];
    API['/v1/reviews/rv-auto'] = {
      review_id: 'rv-auto',
      template: 'email.send@1',
      effect: 'mutation',
      status: 'pending',
      expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      content: { to: [people.noor.email], subject: 'Hello', body: 'Hi.' },
      bindings: {},
      account: people.kai.email,
      attachment_download: false,
      deferred_details: null,
    };
    try {
      const app = await open('/app/connections/accounts/k-mail', 'light');
      try {
        const read = app.page.locator('[data-tool="email.search"]');
        await read.waitFor({ timeout: 10_000 });
        expect(await read.innerText()).toContain('Auto');
        await app.page.locator('[data-tool="email.send"]').click();
        const dialog = app.page.getByRole('dialog');
        expect(
          await dialog
            .locator('[data-tool-choice]')
            .evaluateAll((els) => els.map((e) => e.getAttribute('value'))),
        ).toEqual(['allowed', 'auto', 'ask', 'blocked']);
        await dialog.getByText('lets routine uses through and asks you about the rest.').waitFor();
        await dialog.getByLabel('Auto').check();
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect
          .poll(
            () =>
              posted.findLast((p) => p.path === '/v1/connections/k-mail/tools/email.send')?.body,
          )
          .toEqual({ state: 'auto' });
        expect(app.errors).toEqual([]);
      } finally {
        await app.close();
      }
      const activity = await open('/app/activity', 'light', false, 1440);
      try {
        const row = activity.page.locator('.uses2 .hrow').first();
        await row.waitFor({ timeout: 10_000 });
        expect(await row.innerText()).toContain('Approved by');
        const note = activity.page.locator('[data-entry-auto="email.search"]');
        await note.waitFor();
        expect(await note.innerText()).toContain('Mail only from people you have emailed.');
        await note.getByRole('button', { name: 'Don’t auto-approve this again' }).click();
        await expect
          .poll(
            () =>
              posted.findLast((p) => p.path === '/v1/credentials/c1/tools/k-mail/email.search')
                ?.body,
          )
          .toEqual({ state: 'ask' });
        await note.getByText('will ask you next time.').waitFor();
        expect(await note.getByRole('button').count()).toBe(0);
        expect(activity.errors).toEqual([]);
      } finally {
        await activity.close();
      }
      const review = await open('/app/reviews/rv-auto', 'light');
      try {
        const why = review.page.locator('[data-review-auto]');
        await why.waitFor({ timeout: 10_000 });
        expect(await why.innerText()).toContain(
          `Asked because Send email is set to Auto on ${people.kai.email}`,
        );
        expect(await why.innerText()).toContain('The recipient hasn’t emailed with you before.');
        expect(review.errors).toEqual([]);
      } finally {
        await review.close();
      }
    } finally {
      delete API['/v1/connections'];
      delete API['/v1/access-log'];
      delete API['/v1/reviews'];
      delete API['/v1/reviews/rv-auto'];
    }
  });

  test('sets an agent on each permission on a server from before D187', async () => {
    const own = {
      grant_id: 'o1',
      status: 'active',
      template: 'calendar.read@1',
      template_name: 'Read calendar',
      connector: 'google_calendar',
      connection_ids: [],
      purpose: '',
      owner: { ...ME, target: 'user:u1' },
      requester: { ...ME, target: 'user:u1' },
      nickname: null,
      params: {},
      returned_fields: [],
      valid_from: '2026-10-01T00:00:00Z',
      valid_until: null,
      revoked_at: null,
      review_requirements: { before_release: false },
      assistants: [
        {
          credential_id: 'c1',
          name: 'Claude',
          client_id: 'claude',
          state: 'allowed',
          connection_ids: null,
        },
      ],
    };
    API['/v1/access'] = { role: 'requester', grants: [own], saved_links: [], next_cursor: null };
    const app = await open('/app/connections/assistants/c1', 'light');
    try {
      const menu = app.page.getByLabel('Whether Claude may use your calendar');
      await menu.waitFor({ timeout: 10_000 });
      await menu.selectOption('ask');
      await expect
        .poll(() => posted.find((p) => p.path === '/v1/grants/o1/assistants/c1')?.body)
        .toEqual({ state: 'ask' });
      expect(app.errors).toEqual([]);
    } finally {
      API['/v1/access'] = { role: 'owner', grants: [], saved_links: [], next_cursor: null };
      await app.close();
    }
  });

  test('sends a visitor without a session to the one sign-in page', async () => {
    const response = await render(`${ORIGIN}/app/activity`, {}, [], true);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/auth/login?return_to=%2Fapp%2Factivity');
  });
});

describe('the admin pages', () => {
  test('open only for admins', async () => {
    const overview = await open('/app/admin', 'light');
    try {
      await overview.page.waitForLoadState('networkidle');
      await overview.page.getByText('Server admin').first().waitFor();
      await overview.page.getByText('1 invite').first().waitFor();
      expect(overview.errors).toEqual([]);
    } finally {
      await overview.close();
    }
    const people = await open('/app/admin/people', 'light');
    try {
      await people.page.waitForLoadState('networkidle');
      await people.page.getByText('kim@example.com').first().waitFor();
      expect(people.errors).toEqual([]);
    } finally {
      await people.close();
    }
    isAdmin = false;
    try {
      const member = await render(`${ORIGIN}/app/admin`, {}, []);
      expect(member.headers.get('location')).toBe('/app/home');
    } finally {
      isAdmin = true;
    }
  });

  test('invite someone and show the link once', async () => {
    const app = await open('/app/admin/people', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('button', { name: 'Invite someone' }).click();
      const dialog = app.page.getByRole('dialog', { name: 'Invite someone' });
      await dialog.getByLabel('Email address').fill('lee@example.com');
      await dialog.getByLabel('As').selectOption('admin');
      await dialog.getByRole('button', { name: 'Create invite link' }).click();
      await app.page.getByText('Send this link. It is shown only now.').waitFor();
      expect(posted.at(-1)).toEqual({
        path: '/v1/admin/invites',
        body: { email: 'lee@example.com', role: 'admin' },
      });
      // The list is read on mount and read again after a change.
      await expect.poll(() => app.asked.filter((a) => a === 'GET /v1/admin').length).toBe(2);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('turn a service off after asking, and on again at once', async () => {
    const app = await open('/app/admin/services', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('switch', { name: 'Gmail' }).click();
      const dialog = app.page.getByRole('dialog', { name: 'Turn off Gmail?' });
      await dialog.getByRole('button', { name: 'Turn off' }).click();
      await dialog.waitFor({ state: 'detached' });
      expect(posted.at(-1)).toEqual({ path: '/v1/admin/services/google_gmail/off', body: {} });
      await app.page.getByRole('switch', { name: 'Google Calendar' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/admin/services/google_calendar/on', body: {} });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('show a service as not set up, with no switch, until its connector is', async () => {
    const google = ADMIN.connectors[0]!;
    const saved = google.saved;
    google.saved = null;
    const app = await open('/app/admin/services', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      await app.page.getByText('Not set up').first().waitFor();
      expect(await app.page.getByRole('switch').count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
      google.saved = saved;
    }
  });

  test('change a limit with the Server page’s one Save, sending every one (D136)', async () => {
    const app = await open('/app/admin/server', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      const form = app.page.getByRole('form', { name: 'Server' });
      await form.getByLabel('New people asked a day').fill('0');
      await form.getByRole('button', { name: 'Save' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/v1/admin/server');
      expect(posted.slice(-4).map((one) => one.path)).toEqual([
        '/v1/admin/write-review',
        '/v1/admin/custom-connectors',
        '/v1/admin/limits',
        '/v1/admin/server',
      ]);
      expect(posted.at(-2)).toEqual({
        path: '/v1/admin/limits',
        body: Object.fromEntries(
          Object.entries(ADMIN.limits.values).map(([name, value]) => [
            name,
            name === 'newPeoplePerDay' ? '0' : String(value),
          ]),
        ),
      });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('switch Public and approving new people, and approve someone waiting (D162)', async () => {
    const before = { ...ADMIN };
    Object.assign(ADMIN, {
      federation: 'family',
      federationKey: true,
      federationSettings: { acceptsExternal: false, signupApproval: 'manual' },
      people: [
        ...ADMIN.people,
        { id: 'u3', name: 'Pat', email: 'pat@example.com', role: 'member', approval: 'pending' },
      ],
    });
    const app = await open('/app/admin/server', 'light');
    try {
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('switch', { name: 'Public' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/admin/federation/public/on', body: {} });
      await app.page.goto(`${ORIGIN}/app/admin`);
      await app.page.getByText('Pat wants to join').click();
      await app.page.getByRole('switch', { name: 'Approve new people' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/admin/federation/approval/off', body: {} });
      await app.page.getByText('pat@example.com · waiting for approval').waitFor();
      await app.page.getByRole('button', { name: 'Approve' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({ path: '/v1/admin/people/u3/approve', body: {} });
      expect(app.errors).toEqual([]);
    } finally {
      Object.assign(ADMIN, before);
      await app.close();
    }
  });

  test('set up sign-in with an OpenID provider, showing the redirect URI to register', async () => {
    const app = await open('/app/admin/sign-in', 'light');
    try {
      await app.page.getByText(`${ORIGIN}/api/auth/callback/oidc`).waitFor();
      await app.page.waitForLoadState('networkidle');
      const form = app.page.getByRole('form', { name: 'Provider' });
      await form.getByLabel('Issuer').fill('https://auth.example.com');
      await form.getByLabel('Client ID').fill('client-1');
      await form.getByLabel('Client secret').fill('secret-1');
      await form.getByLabel('Button name').fill('Acme');
      await form.getByLabel('Who can join by signing in').selectOption('open');
      await form.getByRole('button', { name: 'Save' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/v1/admin/sign-in');
      expect(posted.at(-1)!.body).toEqual({
        issuer: 'https://auth.example.com',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        label: 'Acme',
        scopes: '',
        signUp: 'open',
      });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('set up Google and Apple sign-in, keeping saved secrets (D190)', async () => {
    const before = { ...SIGN_IN_SETUP };
    Object.assign(SIGN_IN_SETUP, {
      google: { clientId: '123-abc.apps.googleusercontent.com', signUp: 'open', available: true },
      apple: null,
      linkedWith: ['google'],
    });
    const shot = process.env.EMBASSY_SCREENSHOTS;
    const app = await open('/app/admin/sign-in', 'light');
    try {
      await app.page.getByText('Your account signs in with Google.').waitFor();
      await app.page.waitForLoadState('networkidle');
      if (shot) await app.page.screenshot({ path: `${shot}/admin-sign-in.png`, fullPage: true });
      const google = app.page.getByRole('form', { name: 'Google' });
      await google.getByRole('button', { name: 'Save' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/v1/admin/sign-in/google');
      expect(posted.at(-1)!.body).toEqual({
        clientId: '123-abc.apps.googleusercontent.com',
        clientSecret: '',
        signUp: 'open',
      });
      const apple = app.page.getByRole('form', { name: 'Apple' });
      await apple.getByLabel('Services ID').fill('com.example.signin');
      await apple.getByLabel('Team ID').fill('ABCDE12345');
      await apple.getByLabel('Key ID').fill('KEY1234567');
      await apple.getByLabel('Key (.p8)').fill('-----BEGIN PRIVATE KEY-----');
      await apple.getByRole('button', { name: 'Save' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/v1/admin/sign-in/apple');
      expect(posted.at(-1)!.body).toEqual({
        clientId: 'com.example.signin',
        teamId: 'ABCDE12345',
        keyId: 'KEY1234567',
        privateKey: '-----BEGIN PRIVATE KEY-----',
        signUp: 'invite',
      });
      expect(app.errors).toEqual([]);
    } finally {
      Object.assign(SIGN_IN_SETUP, before);
      await app.close();
    }
  });

  test('guide the setup in the project the admin picks, and reopen a step to redo', async () => {
    const app = await open('/app/admin/google', 'dark');
    try {
      await app.page.waitForLoadState('networkidle');
      await app.page.getByLabel('Project ID').fill('family-calendar');
      await app.page.locator('#step-project').getByRole('button', { name: 'Open' }).click();
      expect(
        await app.page.getByRole('link', { name: 'Open the console' }).getAttribute('href'),
      ).toBe('https://console.example/create?project=family-calendar');
      await app.page.getByText('Create a project in family-calendar.').waitFor();
      await app.page.getByLabel('Client ID').fill('nope');
      await app.page.getByLabel('Client secret').fill('secret');
      await app.page.getByRole('button', { name: 'Save' }).click();
      await app.page.getByText('The client ID must end in .apps.googleusercontent.com.').waitFor();
      await app.page.locator('#step-client').getByText('Redo this step').waitFor();
      expect(posted.at(-1)).toEqual({
        path: '/v1/admin/connectors/google',
        body: {
          clientId: 'nope',
          clientSecret: 'secret',
          project: 'family-calendar',
        },
      });
      expect(app.errors.filter((e) => !e.includes('400'))).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('the pages before signing in', () => {
  test('signs in on the app’s page and goes back to the page it came from', async () => {
    const app = await open('/app/login?next=%2Fapp%2Factivity', 'light', true);
    try {
      const go = app.page.getByRole('button', { name: 'Continue', exact: true });
      await go.waitFor();
      await app.page.waitForLoadState('networkidle');
      // A server without a brand of its own (D194): no wordmark above the card,
      // the card names the server and its address, and the software is credited at the foot.
      expect(await app.page.locator('.gate-mark').count()).toBe(0);
      await app.page.getByRole('heading', { name: 'Sign in to Family' }).waitFor();
      expect(await app.page.locator('.gate-host').textContent()).toBe('embassy.test');
      expect(await app.page.locator('.gate-server').textContent()).toContain('embassy.test');
      await app.page.getByText('Runs on').waitFor();
      // A refused field says why on the page, not only in the browser's bubble.
      await go.click();
      await app.page.getByText('Email:').waitFor();
      // One thing at a time (D194): the address, then its password at its own step.
      await app.page.getByLabel('Email').fill('olive@example.com');
      await go.click();
      await app.page.waitForURL(`${ORIGIN}/app/login?next=%2Fapp%2Factivity&step=password`);
      await app.page.getByText('olive@example.com').waitFor();
      await app.page.getByLabel('Password').fill('olive-password');
      await app.page.getByRole('button', { name: 'Sign in' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/activity`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/email',
        body: {
          email: 'olive@example.com',
          password: 'olive-password',
          callbackURL: '/app/activity',
        },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('asks for a reload when something in front of the server answers instead', async () => {
    const app = await open('/app/login', 'light', true);
    try {
      // As a firewall answers a request it wants a fresh page load for.
      await app.page.route(`${ORIGIN}/api/auth/sign-in/email`, (route) =>
        route.fulfill({ status: 202, contentType: 'text/html', body: '<html></html>' }),
      );
      await app.page.getByRole('button', { name: 'Continue', exact: true }).waitFor();
      await app.page.waitForLoadState('networkidle');
      await app.page.getByLabel('Email').fill('olive@example.com');
      await app.page.getByRole('button', { name: 'Continue', exact: true }).click();
      await app.page.getByLabel('Password').fill('olive-password');
      await app.page.getByRole('button', { name: 'Sign in' }).click();
      await app.page.getByText('Reload this page, then try again.').waitFor();
      expect(app.page.url()).toBe(`${ORIGIN}/app/login?step=password`);
    } finally {
      await app.close();
    }
  });

  test('emails a sign-in link that comes back to the page it came from', async () => {
    const app = await open('/app/login?next=%2Fapp%2Factivity', 'light', true);
    try {
      await app.page.getByRole('button', { name: 'Continue', exact: true }).waitFor();
      await app.page.waitForLoadState('networkidle');
      await app.page.getByLabel('Email').fill('olive@example.com');
      await app.page.getByRole('button', { name: 'Continue', exact: true }).click();
      await app.page.getByRole('button', { name: 'Email me a sign-in link instead' }).click();
      await app.page.getByText('has an account here, a sign-in link is on its way').waitFor();
      expect(app.page.url()).toContain('step=link');
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/magic-link',
        body: {
          email: 'olive@example.com',
          callbackURL: '/app/activity',
          errorCallbackURL: '/app/login',
        },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('says when a sign-in link no longer works', async () => {
    const app = await open('/app/login?error=INVALID_TOKEN', 'light', true);
    try {
      await app.page.getByText('That sign-in link has expired or was used already.').waitFor();
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('says who approves someone waiting to join, and promises no email (D177)', async () => {
    const app = await open('/app/login?error=account_pending_approval', 'light', true);
    try {
      await app.page.getByText('You’re almost in').waitFor();
      const text = (await app.page.locator('main').textContent()) ?? '';
      expect(text).toContain('approves each new person');
      expect(text).not.toContain('email');
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('opens setup only while the server has no admin', async () => {
    const response = await render(`${ORIGIN}/app/setup`, {}, [], true);
    expect(response.headers.get('location')).toBe('/app/login');
  });

  test('opens a new server’s setup page without an error to report', async () => {
    notSetUp = true;
    const app = await open('/app/setup', 'light', true);
    try {
      await app.page.getByRole('button', { name: 'Create the admin account' }).waitFor();
      await app.page.waitForLoadState('networkidle');
      // No one can be signed in before the first admin: the page asks only about the server.
      expect(app.asked).not.toContain('GET /v1/me');
      expect(app.asked).not.toContain('GET /app/api/setup');
      expect(await app.page.getByText('Error details').count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      notSetUp = false;
      await app.close();
    }
  });

  test('accepts an invitation, and says when one is gone', async () => {
    const gone = await render(`${ORIGIN}/app/invite/gone`, {}, [], true);
    expect(gone.status).toBe(404);
    const goneApp = await open('/app/invite/gone', 'light', true);
    try {
      await goneApp.page.getByText('Invitation not valid').waitFor();
    } finally {
      await goneApp.close();
    }
    const app = await open('/app/invite/good', 'dark', true);
    try {
      await app.page.getByRole('heading', { name: 'Join Family' }).waitFor();
      await app.page
        .getByText('Olive Owner invited you to create an account as sam@example.com.')
        .waitFor();
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('signs in with a code by email, and signs up with a password confirmed by one (D191)', async () => {
    const before = API['/app/api/sign-in'];
    API['/app/api/sign-in'] = {
      setup: false,
      password: true,
      email_codes: true,
      email_sign_up: true,
      server_name: 'Family',
      public_url: ORIGIN,
    };
    const shot = process.env.EMBASSY_SCREENSHOTS;
    const app = await open('/app/login', 'light', true);
    try {
      await app.page.getByRole('button', { name: 'Continue', exact: true }).waitFor();
      await app.page.waitForLoadState('networkidle');
      if (shot) await app.page.screenshot({ path: `${shot}/login-codes.png`, fullPage: true });
      await app.page.getByLabel('Email').fill('sam@example.com');
      await app.page.getByRole('button', { name: 'Continue', exact: true }).click();
      await app.page.getByRole('button', { name: 'Email me a code instead' }).click();
      await expect
        .poll(() => posted.at(-1)?.path)
        .toBe('/api/auth/email-otp/send-verification-otp');
      expect(posted.at(-1)!.body).toEqual({ email: 'sam@example.com', type: 'sign-in' });
      const enter = app.page.getByRole('form', { name: 'Enter your code' });
      if (shot) await app.page.screenshot({ path: `${shot}/login-code-entry.png`, fullPage: true });
      // The eighth character sends the code (D194), taken in capitals (D226).
      await enter.getByLabel('Code').fill('7kq4m2xa');
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toMatchObject({
        path: '/api/auth/sign-in/email-otp',
        body: { email: 'sam@example.com', otp: '7KQ4M2XA' },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      await app.close();
    }
    const signUp = await open('/app/login', 'light', true);
    try {
      await signUp.page.waitForLoadState('networkidle');
      await signUp.page.getByRole('button', { name: 'Create an account' }).click();
      const form = signUp.page.getByRole('form', { name: 'Create your account' });
      await form.getByLabel('Email').fill('pat@example.com');
      await form.getByLabel('Password').fill('a-good-password');
      await form.getByRole('button', { name: 'Create account' }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/api/auth/sign-up/email');
      expect(posted.at(-1)!.body).toMatchObject({ email: 'pat@example.com', name: '' });
      await signUp.page
        .getByText('To finish, enter the code we sent to pat@example.com.')
        .waitFor();
      if (shot)
        await signUp.page.screenshot({ path: `${shot}/sign-up-confirm.png`, fullPage: true });
      const confirm = signUp.page.getByRole('form', { name: 'Confirm your email' });
      await confirm.getByLabel('Code').fill('M2XA7KQ4');
      await expect.poll(() => posted.at(-1)?.path).toBe('/api/auth/email-otp/verify-email');
      expect(posted.at(-1)!.body).toMatchObject({ email: 'pat@example.com', otp: 'M2XA7KQ4' });
    } finally {
      API['/app/api/sign-in'] = before;
      await signUp.close();
    }
  });

  test('signs in with Google or Apple beside a password (D190)', async () => {
    const before = API['/app/api/sign-in'];
    API['/app/api/sign-in'] = {
      setup: false,
      password: true,
      providers: [
        { id: 'google', label: 'Google', sign_up: true },
        { id: 'apple', label: 'Apple', sign_up: false },
      ],
      server_name: 'Family',
      public_url: ORIGIN,
    };
    const shot = process.env.EMBASSY_SCREENSHOTS;
    const app = await open('/app/login', 'light', true);
    try {
      await app.page.getByText('New here? Continue with Google to create your account.').waitFor();
      expect(await app.page.getByLabel('Email').count()).toBe(1);
      await app.page.waitForLoadState('networkidle');
      if (shot)
        await app.page.screenshot({ path: `${shot}/login-google-apple.png`, fullPage: true });
      await app.page.getByRole('button', { name: 'Continue with Apple' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/social',
        body: {
          provider: 'apple',
          callbackURL: '/app/home',
          errorCallbackURL: '/app/login?next=%2Fapp%2Fhome',
        },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      API['/app/api/sign-in'] = before;
      await app.close();
    }
  });

  test('signs in with the admin’s OpenID provider, passing a phone’s hints on (D62)', async () => {
    const before = API['/app/api/sign-in'];
    API['/app/api/sign-in'] = {
      setup: false,
      google: false,
      oidc: { label: 'Acme', sign_up: true, available: true },
      password: false,
      server_name: 'Family',
      public_url: ORIGIN,
    };
    const next = '/app/mobile/return';
    const app = await open(
      `/app/login?next=${encodeURIComponent(next)}&screen_hint=sign-up&max_age=0&error=not_invited`,
      'light',
      true,
    );
    try {
      await app.page
        .getByText('There is no account on Family for the address Acme gave.')
        .waitFor();
      await app.page.getByText('New here? Continue with Acme to create your account.').waitFor();
      expect(await app.page.getByLabel('Password').count()).toBe(0);
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('button', { name: 'Continue with Acme' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/social',
        body: {
          provider: 'oidc',
          callbackURL: next,
          errorCallbackURL: `/app/login?next=${encodeURIComponent(next)}&screen_hint=sign-up&max_age=0`,
          additionalParams: { screen_hint: 'sign-up', max_age: '0' },
        },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      API['/app/api/sign-in'] = before;
      await app.close();
    }
  });

  test('goes straight to the provider when it is the only way in, as the phones do (D62)', async () => {
    const before = API['/app/api/sign-in'];
    API['/app/api/sign-in'] = {
      setup: false,
      google: false,
      oidc: { label: 'Acme', sign_up: true, available: true },
      password: false,
      recover: false,
      server_name: 'Family',
      public_url: ORIGIN,
    };
    const social = () => posted.filter((p) => p.path === '/api/auth/sign-in/social').length;
    const earlier = social();
    const app = await open('/app/login?next=%2Fapp%2Factivity', 'light', true);
    try {
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/social',
        body: {
          provider: 'oidc',
          callbackURL: '/app/activity',
          errorCallbackURL: '/app/login?next=%2Fapp%2Factivity',
        },
      });
      expect(social()).toBe(earlier + 1);
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      API['/app/api/sign-in'] = before;
      await app.close();
    }
  });

  test('after signing out, goes to the provider and has it ask again', async () => {
    const before = API['/app/api/sign-in'];
    API['/app/api/sign-in'] = {
      setup: false,
      google: false,
      oidc: { label: 'Acme', sign_up: true, available: true },
      password: false,
      recover: false,
      server_name: 'Family',
      public_url: ORIGIN,
    };
    const app = await open('/app/login?signed_out=1', 'light', true);
    try {
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/sign-in/social',
        body: {
          provider: 'oidc',
          callbackURL: '/app/home',
          errorCallbackURL: '/app/login?next=%2Fapp%2Fhome&max_age=0',
          additionalParams: { max_age: '0' },
        },
      });
      expect(app.errors.filter((e) => !e.includes('401'))).toEqual([]);
    } finally {
      API['/app/api/sign-in'] = before;
      await app.close();
    }
  });

  test('asks a browser signed in already whether a phone app continues as them (D137)', async () => {
    const app = await open(`/app/login?next=${encodeURIComponent('/app/mobile/return')}`, 'light');
    try {
      // Not sent on to the return: the person chooses, with a form that posts there.
      expect(new URL(app.page.url()).pathname).toBe('/app/login');
      await app.page.getByRole('button', { name: 'Use another account' }).waitFor();
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('button', { name: 'Continue as olive@example.com' }).click();
      await expect
        .poll(() => posted.at(-1))
        .toEqual({
          path: '/app/mobile/return',
          body: { choice: 'continue' },
        });
    } finally {
      await app.close();
    }
  });

  test('carries an assistant’s signed request through consent exactly as written', async () => {
    const query =
      '?client_id=c1&scope=openid&ba_param=ba_param&ba_param=client_id&ba_param=scope&sig=a%2Bb%3D';
    const app = await open(`/app/consent${query}`, 'light');
    try {
      await app.page.getByRole('heading', { name: /^Claude wants to connect to / }).waitFor();
      expect(new URL(app.page.url()).search).toBe(query);
      await app.page.getByRole('button', { name: 'Connect' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(posted.at(-1)).toEqual({
        path: '/api/auth/oauth2/consent',
        body: { accept: true, oauth_query: query.slice(1) },
      });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('says who is signed in on consent, and uses another account for the same request', async () => {
    const query =
      '?client_id=c1&scope=openid&ba_param=ba_param&ba_param=client_id&ba_param=scope&sig=s1';
    const app = await open(`/app/consent${query}`, 'light');
    try {
      await app.page.getByRole('heading', { name: /^Claude wants to connect to / }).waitFor();
      // Rendered on the server with the person the browser is signed in as.
      expect(await app.page.getByText('Olive Owner · olive@example.com').count()).toBe(1);
      await app.page.waitForLoadState('networkidle');
      await app.page.getByRole('button', { name: 'Not you?' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/login${query}&signed_out=1`);
      expect(posted.at(-1)).toEqual({
        path: '/auth/logout',
        body: { oauth_query: query.slice(1) },
      });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('signs in for an assistant with only the signed request, not the page’s own hints', async () => {
    const signed = 'client_id=c1&ba_param=ba_param&ba_param=client_id&sig=s2';
    const app = await open(`/app/login?${signed}&signed_out=1`, 'light', true);
    try {
      await app.page.getByText('You’re signed out.').waitFor();
      await app.page.waitForLoadState('networkidle');
      await app.page.getByLabel('Email').fill('sam@example.com');
      await app.page.getByRole('button', { name: 'Continue', exact: true }).click();
      // The next step keeps the signed request.
      await app.page.waitForURL(/[?&]sig=s2.*step=password/);
      await app.page.getByLabel('Password').fill('sam-password-1');
      await app.page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect.poll(() => posted.at(-1)?.path).toBe('/api/auth/sign-in/email');
      expect(posted.at(-1)!.body).toMatchObject({ oauth_query: signed });
    } finally {
      await app.close();
    }
  });
});

describe('the developer portal (D212, D221, D232)', () => {
  test('pictures its pages, when asked for screenshots', async () => {
    const shot = process.env.EMBASSY_SCREENSHOTS;
    if (!shot) return;
    await mkdir(shot, { recursive: true });
    for (const [name, path] of [
      ['developers', '/app/developers'],
      ['developers-new', '/app/developers/new'],
      ['developers-yours', '/app/developers/connectors/%40olive%2Ftasks?saved=1'],
      ['developers-key', '/app/developers/connectors/%40olive%2Fcf-dns'],
    ] as const)
      for (const theme of ['light', 'dark'] as const)
        for (const width of [1280, 390]) {
          const app = await open(path, theme, false, width);
          try {
            await app.page.locator('h1').first().waitFor();
            await app.page.waitForTimeout(300);
            await app.page.screenshot({
              path: `${shot}/${name}-${theme}-${width}.png`,
              fullPage: true,
            });
          } finally {
            await app.close();
          }
        }
  });

  test('lists your connectors only, and opens a new one', async () => {
    const app = await open('/app/developers', 'light');
    try {
      const list = app.page.getByRole('region', { name: 'Your connectors' });
      await list.getByRole('link', { name: /Tasks/ }).waitFor();
      expect(await list.getByRole('link').count()).toBe(1);
      expect(await list.getByText('by ').count()).toBe(0);
      expect(
        await app.page.getByRole('link', { name: 'How to write a connector' }).getAttribute('href'),
      ).toBe('/developers/guide');
      await app.page.getByRole('link', { name: 'New connector' }).click();
      await app.page.getByRole('heading', { name: 'New connector', level: 1 }).waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('a new connector is named after your username, checked, and saved at once', async () => {
    const app = await open('/app/developers/new', 'light');
    try {
      const page = app.page;
      await page.getByText('@olive/').waitFor();
      await page.getByLabel('Its name, after your username').fill('notes');
      // The redirect address to register follows the name.
      await page.getByText(`${ORIGIN}/v1/connections/%40olive%2Fnotes/callback`).waitFor();
      await page.getByLabel('Title, as people see it').fill('Notes');
      await page.getByLabel('Authorize address').fill('https://notes.example/oauth/authorize');
      await page.getByLabel('Token address').fill('https://notes.example/oauth/token');
      await page.getByLabel('Client ID').fill('notes-client');
      await page.getByLabel('Client secret').fill('notes-secret');
      await page
        .getByLabel('Its document’s https address')
        .fill('https://notes.example/openapi.json');
      const rules = page.getByLabel('Rule template (YAML)');
      expect(await rules.inputValue()).toContain('tools:');
      // A problem in the template is named by its field and line.
      await rules.fill('tools:\n  - name: x\n    effect: maybe\n');
      await page.getByRole('button', { name: 'Check' }).click();
      await page.getByText('line 5: must be read or write').waitFor();
      await rules.fill('tools:\n  - name: list_notes\n');
      await page.getByRole('button', { name: 'Check' }).click();
      await page.getByText('@olive/notes 1.0.0 is ready').waitFor();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      // Saved without a trip to the provider: its page connects the account.
      await page.waitForURL(/\/app\/developers\/connectors\/%40olive%2Fnotes\?saved=1$/);
      expect(posted.find((p) => p.path === '/v1/dev/form/save')?.body).toMatchObject({
        name: 'notes',
        title: 'Notes',
        apis: [{ name: 'api', url: 'https://notes.example/openapi.json', text: '' }],
        oauth: {
          authorize_url: 'https://notes.example/oauth/authorize',
          client_id: 'notes-client',
          client_secret: 'notes-secret',
        },
        rules: 'tools:\n  - name: list_notes\n',
      });
      expect(
        app.errors.filter((e) => !e.includes('status of 422') && !e.includes('status of 404')),
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('an API key connector is saved with no key, and its page asks for one (D224, D232)', async () => {
    const app = await open('/app/developers/new', 'light');
    try {
      const page = app.page;
      await page.getByText('@olive/').waitFor();
      await page.getByLabel('Its name, after your username').fill('cf-dns');
      await page.getByLabel('Title, as people see it').fill('Cloudflare DNS');
      await page.getByLabel('How accounts sign in').selectOption('api_key');
      // No OAuth client to give: the key's own fields instead.
      expect(await page.getByLabel('Client ID').count()).toBe(0);
      await page.getByLabel('What the key is called').fill('Cloudflare API token');
      expect(await page.getByLabel('Header', { exact: true }).inputValue()).toBe('Authorization');
      expect(await page.getByLabel('Its value').inputValue()).toBe("'Bearer ' + key");
      expect(await page.getByLabel('A key to try it with').count()).toBe(0);
      await page
        .getByLabel('Its document’s https address')
        .fill('https://docs.example/cloudflare.json');
      await page.getByText('Headers and operations that only read').click();
      await page
        .getByLabel('Headers every call sends, one Name: value a line')
        .fill('X-Client: embassy');
      await page
        .getByLabel('Operations that only read though they are no GET, such as a search')
        .fill('verify_token');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.waitForURL(/\/app\/developers\/connectors\/%40olive%2Fcf-dns\?saved=1$/);
      expect(posted.findLast((p) => p.path === '/v1/dev/form/save')?.body).toMatchObject({
        name: 'cf-dns',
        sign_in: 'api_key',
        apis: [{ headers: 'X-Client: embassy', read_only: 'verify_token' }],
        api_key: {
          label: 'Cloudflare API token',
          in: 'header',
          name: 'Authorization',
        },
      });
      const saved = posted.findLast((p) => p.path === '/v1/dev/form/save')?.body;
      expect(saved?.oauth).toBeUndefined();
      expect((saved?.api_key as Record<string, unknown> | undefined)?.key).toBeUndefined();
      expect(posted.some((p) => p.path === '/v1/connections/key')).toBe(false);
      await page.getByText('Connect your account with its key below').waitFor();
      await page
        .getByLabel('Connect your own Cloudflare DNS account with its Cloudflare API token')
        .waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('an API key connector’s page shows how its key is sent and connects with a key', async () => {
    const app = await open('/app/developers/connectors/%40olive%2Fcf-dns', 'light');
    try {
      const page = app.page;
      await page.getByRole('heading', { name: 'Cloudflare DNS', level: 1 }).waitFor();
      await page.getByRole('heading', { name: 'Sign-in: API key' }).waitFor();
      await page.getByText('X-Client: embassy').waitFor();
      expect(await page.getByText('Redirect address').count()).toBe(0);
      await page
        .getByLabel('Connect your own Cloudflare DNS account with its Cloudflare API token')
        .fill('cf-token-2');
      await page.getByRole('button', { name: 'Connect your account' }).click();
      await page.getByText('Connected Cloudflare token 7.').waitFor();
      expect(posted.findLast((p) => p.path === '/v1/connections/key')?.body).toEqual({
        connector: '@olive/cf-dns',
        key: 'cf-token-2',
      });
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('your connector’s page shows how it is made, says it was saved, and connects your account', async () => {
    const app = await open('/app/developers/connectors/%40olive%2Ftasks?saved=1', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Tasks', level: 1 }).waitFor();
      await app.page.getByText('Connect your account below to try its sign-in').waitFor();
      await app.page.getByText(`${ORIGIN}/v1/connections/%40olive%2Ftasks/callback`).waitFor();
      expect(await app.page.getByText('@olive/tasks.list_tasks').count()).toBe(1);
      expect(await app.page.getByRole('link', { name: 'Edit' }).getAttribute('href')).toBe(
        '/app/developers/connectors/%40olive%2Ftasks/edit',
      );
      const leaving = app.page.waitForRequest('https://provider.test/**');
      await app.page.getByRole('button', { name: 'Connect your account' }).click();
      expect((await leaving).url()).toBe('https://provider.test/authorize?connector=tasks');
      expect(app.errors.filter((e) => !e.includes('provider.test'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('your connector stays listed with its account’s status, disconnects, connects again and is deleted (D236)', async () => {
    const LIST = '/v1/dev/connectors';
    const PAGE = '/v1/dev/connectors/%40olive%2Ftasks';
    const account = { id: 'acc-1', external_account_label: people.kai.email, status: 'connected' };
    const as = (status: string) => {
      const one = { ...DEV_CONNECTOR, accounts: [{ ...account, status }] };
      API[PAGE] = one;
      const listed: Record<string, unknown> = { ...one };
      delete listed.tools;
      API[LIST] = [listed];
    };
    as('connected');
    const app = await open('/app/developers', 'light');
    try {
      const row = app.page.locator('[data-connector="@olive/tasks"]');
      expect(await row.locator('[data-connector-status]').innerText()).toBe('Connected');
      await row.click();
      await app.page.getByRole('heading', { name: 'Tasks', level: 1 }).waitFor();
      await app.page.locator('[data-dev-account]').getByText(people.kai.email).waitFor();
      expect(await app.page.getByRole('button', { name: 'Connect again' }).count()).toBe(0);
      // Disconnect asks first; the connector stays, to connect again.
      await app.page.locator('[data-dev-disconnect]').click();
      const dialog = app.page.getByRole('dialog', { name: `Disconnect ${people.kai.email}?` });
      as('revoked');
      await dialog.getByRole('button', { name: 'Disconnect' }).click();
      await app.page.getByRole('button', { name: 'Connect again' }).waitFor();
      expect(app.asked).toContain('DELETE /v1/connections/acc-1');
      expect(await app.page.locator('[data-dev-account]').getByText('Disconnected').count()).toBe(
        1,
      );
      // Delete at the foot asks first, then goes back to the list.
      await app.page.locator('[data-dev-delete]').click();
      const asking = app.page.getByRole('dialog', { name: 'Delete @olive/tasks?' });
      API[LIST] = [];
      await asking.getByRole('button', { name: 'Delete connector' }).click();
      await app.page.waitForURL(`${ORIGIN}/app/developers`);
      expect(app.asked).toContain('DELETE /v1/dev/connectors/%40olive%2Ftasks');
      await app.page.getByText('You have not defined a connector yet.').waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      delete API[LIST];
      delete API[PAGE];
      await app.close();
    }
  });

  test('someone else’s connector is not found', async () => {
    const app = await open('/app/developers/connectors/%40sam%2Fecho', 'light');
    try {
      await app.page.getByText('Not found.').waitFor();
      expect(await app.page.getByRole('heading', { name: 'Echo' }).count()).toBe(0);
      expect(await app.page.getByRole('link', { name: 'Edit' }).count()).toBe(0);
    } finally {
      await app.close();
    }
  });

  test('editing keeps the name and the saved secret', async () => {
    const app = await open('/app/developers/connectors/%40olive%2Ftasks/edit', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Edit Tasks', level: 1 }).waitFor();
      expect(await app.page.getByLabel('Its name, after your username').inputValue()).toBe(
        '@olive/tasks',
      );
      expect(await app.page.getByLabel('Client ID').inputValue()).toBe('tasks-client');
      expect(await app.page.getByLabel('Client secret').getAttribute('placeholder')).toBe(
        'Saved; leave empty to keep it',
      );
      await app.page.getByRole('button', { name: 'Check' }).click();
      await expect
        .poll(() => posted.findLast((p) => p.path === '/v1/dev/form/check')?.body)
        .toMatchObject({ id: '@olive/tasks', oauth: { client_secret: '' } });
    } finally {
      await app.close();
    }
  });
});

describe('Custom connectors from Home and Add a connector (D222, D232)', () => {
  test('Home links to the portal once you have saved a connector, and the portal keeps the app’s places', async () => {
    const setup = API['/app/api/setup'] as Record<string, unknown>;
    const nav = (app: { page: Page }) =>
      app.page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link');
    setup.developers = true;
    let app = await open('/app/home', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Agents' }).waitFor();
      expect(await app.page.getByRole('link', { name: /Your connectors/ }).count()).toBe(0);
    } finally {
      await app.close();
    }
    setup.developer = true;
    app = await open('/app/home', 'light');
    try {
      const link = app.page.getByRole('link', { name: /Your connectors/ });
      await link.waitFor();
      expect(await link.getAttribute('href')).toBe('/app/developers');
      // Home's section is named as the portal is.
      expect(await app.page.locator('#h-developers').innerText()).toBe('Custom connectors');
      // Elsewhere the places are as they were, the portal not among them.
      expect(await nav(app).allInnerTexts()).not.toContain('Custom connectors');
      expect(await nav(app).allInnerTexts()).not.toContain('Developers');
      expect(await nav(app).count()).toBeGreaterThan(1);
      const shot = process.env.EMBASSY_SCREENSHOTS;
      if (shot) await app.page.screenshot({ path: `${shot}/home-developers.png`, fullPage: true });
    } finally {
      await app.close();
    }
    app = await open('/app/developers', 'light');
    try {
      await app.page.getByRole('heading', { name: 'Custom connectors', level: 1 }).waitFor();
      // The tab and the account menu name it the same way; the address stays.
      expect(await app.page.title()).toMatch(/ · Custom connectors$/);
      await app.page.getByRole('button', { name: 'Your account' }).click();
      const item = app.page.locator('a.mi[href="/app/developers"]');
      expect(await item.innerText()).toBe('Custom connectors');
      await app.page.keyboard.press('Escape');
      // Part of the app, with its places, Home first.
      const places = nav(app);
      expect(await places.count()).toBeGreaterThan(1);
      expect(await places.first().getAttribute('href')).toBe('/app/home');
      const shot = process.env.EMBASSY_SCREENSHOTS;
      if (shot) await app.page.screenshot({ path: `${shot}/portal-nav.png` });
    } finally {
      await app.close();
    }
    // On a phone, the bar at the bottom keeps them too.
    app = await open('/app/developers', 'light', false, 390);
    try {
      await app.page.getByRole('heading', { name: 'Custom connectors', level: 1 }).waitFor();
      const bar = app.page.getByRole('navigation', { name: 'Places' }).getByRole('link');
      expect(await bar.count()).toBeGreaterThan(1);
    } finally {
      delete setup.developers;
      delete setup.developer;
      await app.close();
    }
  });

  test('Add a connector ends with Custom connector, which opens the portal, while custom connectors are On', async () => {
    const setup = API['/app/api/setup'] as Record<string, unknown>;
    let app = await open('/app/connections?add=1', 'light');
    try {
      await app.page.getByRole('dialog', { name: 'Add a connector' }).waitFor();
      expect(await app.page.getByRole('link', { name: 'Custom connector' }).count()).toBe(0);
    } finally {
      await app.close();
    }
    setup.developers = true;
    app = await open('/app/connections?add=1', 'light');
    try {
      const dialog = app.page.getByRole('dialog', { name: 'Add a connector' });
      const choices = dialog.locator('.pick > *');
      await choices.first().waitFor();
      const last = choices.last();
      expect(await last.innerText()).toBe('Custom connector');
      await last.click();
      await app.page.getByRole('heading', { name: 'Custom connectors', level: 1 }).waitFor();
      expect(new URL(app.page.url()).pathname).toBe('/app/developers');
      expect(app.errors).toEqual([]);
    } finally {
      delete setup.developers;
      await app.close();
    }
  });
});

describe('approving a change to an event (D261)', () => {
  const kai = people.kai;
  const me = { ...ME, target: 'user:u1' };
  const start = new Date(Date.now() + 3 * 86_400_000);
  start.setUTCHours(10, 0, 0, 0);
  const request = {
    id: 'r-change',
    status: 'pending',
    purpose: 'The dentist moved',
    params: { event_id: 'e1', delete: true },
    scope: null,
    search: null,
    extends: null,
    template_ref: 'calendar.update@1',
    template_name: 'Change or delete calendar events',
    connector_slug: 'google_calendar',
    connector_display_name: 'Google Calendar',
    requested_validity_days: 30,
    requested_expires_at: null,
    requested_data_window: null,
    owner_chooses_expiry: true,
    requester: { id: 'p-kai', handle: kai.handle, display_name: kai.name, avatar_url: null },
    owner: me,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    decided_at: null,
    decision_note: null,
    grant_id: null,
    created_at: new Date().toISOString(),
  };
  const calendar = {
    id: 'c-cal',
    connector_slug: 'google_calendar',
    connector_display_name: 'Google Calendar',
    external_account_label: people.olive.email,
    backend: 'composio.sessions',
    status: 'connected',
    granted_scopes: [],
    expires_at: null,
    created_at: '2026-10-01T00:00:00Z',
  };
  const written = TEMPLATES.find((t) => t.ref === 'calendar.write@1')!;
  const template = {
    ...written,
    ref: 'calendar.update@1',
    slug: 'calendar.update',
    name: 'Change or delete calendar events',
    tool: 'update_calendar',
    operation: 'calendar.update',
    returned_fields: ['status', 'event_id', 'event'],
  };
  const preview = `/v1/requests/${request.id}/preview`;
  const found = {
    outcome: 'results',
    count: 1,
    sample: [
      {
        id: 'e1',
        title: 'Dentist',
        time: {
          kind: 'timed',
          start: start.toISOString(),
          end: new Date(start.getTime() + 3_600_000).toISOString(),
          timezone: 'UTC',
        },
        status: 'confirmed',
        location: 'High Street',
      },
    ],
    note: 'What this change would touch in your account, as it is now, shown only to you.',
  };

  test('shows the event as it is now, and approving asks for nothing more', async () => {
    const setup = API['/app/api/setup'] as Record<string, unknown>;
    setup.definitions = CATALOG;
    API['/v1/requests'] = [request];
    API['/v1/connections'] = [calendar];
    API['/v1/templates/calendar.update%401'] = template;
    API[preview] = found;
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      const change = app.page.locator('[data-change-action]');
      await change.getByText('Delete this event').waitFor({ timeout: 10_000 });
      await change.getByText('Dentist').waitFor();
      await change.getByText('High Street').waitFor();
      expect(await change.innerText()).toContain('This event in your account as it is now');
      // The owner read the exact change: no second confirmation to switch.
      expect(await app.page.getByRole('switch', { name: 'Confirm each one' }).count()).toBe(0);
      posted.length = 0;
      await app.page
        .getByRole('form', { name: 'Approve this request' })
        .getByRole('button', { name: 'Approve', exact: true })
        .click();
      await expect
        .poll(() => posted.find((p) => p.path === `/v1/requests/${request.id}/approve`)?.body)
        .toMatchObject({ guardrails: { before_mutation: false }, connection_ids: [calendar.id] });
      expect(app.errors).toEqual([]);
    } finally {
      delete setup.definitions;
      delete API['/v1/requests'];
      delete API['/v1/connections'];
      delete API['/v1/templates/calendar.update%401'];
      delete API[preview];
      await app.close();
    }
  });

  test('looks for the event in each chosen account, as each call names its own', async () => {
    const setup = API['/app/api/setup'] as Record<string, unknown>;
    setup.definitions = CATALOG;
    const other = { ...calendar, id: 'c-cal-2', external_account_label: people.noor.email };
    API['/v1/requests'] = [request];
    API['/v1/connections'] = [calendar, other];
    API['/v1/templates/calendar.update%401'] = template;
    // The first account has not got it; the second has.
    API[`${preview}?connection_id=${calendar.id}`] = {
      outcome: 'none',
      count: 0,
      sample: [],
      note: 'None of what this change names is in this account.',
    };
    API[`${preview}?connection_id=${other.id}`] = found;
    posted.length = 0;
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      const change = app.page.locator('[data-change-action]');
      await change.getByText('Dentist').waitFor({ timeout: 10_000 });
      expect(await change.innerText()).toContain('This event in your account as it is now');
      expect(posted.filter((p) => p.path === preview)).toHaveLength(2);
      expect(app.errors).toEqual([]);
    } finally {
      delete setup.definitions;
      delete API['/v1/requests'];
      delete API['/v1/connections'];
      delete API['/v1/templates/calendar.update%401'];
      delete API[`${preview}?connection_id=${calendar.id}`];
      delete API[`${preview}?connection_id=${other.id}`];
      await app.close();
    }
  });
});

describe('approving an email request (D237)', () => {
  const kai = people.kai;
  const me = { ...ME, target: 'user:u1' };
  const request = {
    id: 'r-mail',
    status: 'pending',
    purpose: 'Find the school newsletter',
    params: { query: 'from:school' },
    scope: null,
    search: null,
    extends: null,
    template_ref: 'email.query@1',
    template_name: 'Read email matching a search',
    connector_slug: 'google_gmail',
    connector_display_name: 'Gmail',
    requested_validity_days: 30,
    requested_expires_at: null,
    requested_data_window: null,
    owner_chooses_expiry: true,
    requester: { id: 'p-kai', handle: kai.handle, display_name: kai.name, avatar_url: null },
    owner: me,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    decided_at: null,
    decision_note: null,
    grant_id: null,
    created_at: new Date().toISOString(),
  };
  const mailbox = {
    id: 'c-mail',
    connector_slug: 'google_gmail',
    connector_display_name: 'Gmail',
    external_account_label: people.olive.email,
    backend: 'composio.sessions',
    status: 'connected',
    granted_scopes: [],
    expires_at: null,
    created_at: '2026-10-01T00:00:00Z',
  };
  const setup = API['/app/api/setup'] as Record<string, unknown>;
  const stub = () => {
    setup.definitions = CATALOG;
    API['/v1/requests'] = [request];
    API['/v1/connections'] = [mailbox];
    API['/v1/templates/email.query%401'] = TEMPLATES.find((t) => t.ref === 'email.query@1');
  };
  const unstub = () => {
    delete setup.definitions;
    delete API['/v1/requests'];
    delete API['/v1/connections'];
    delete API['/v1/templates/email.query%401'];
  };

  test('attachment downloads start on, and the approval sends them on', async () => {
    stub();
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      const downloads = app.page.getByRole('switch', { name: /^Attachments/ });
      await downloads.waitFor({ timeout: 10_000 });
      expect(await downloads.isChecked()).toBe(true);
      posted.length = 0;
      await app.page
        .getByRole('form', { name: 'Approve this request' })
        .getByRole('button', { name: 'Approve', exact: true })
        .click();
      await expect
        .poll(() => posted.find((p) => p.path === `/v1/requests/${request.id}/approve`)?.body)
        .toMatchObject({ attachment_downloads: true, connection_ids: [mailbox.id] });
    } finally {
      unstub();
      await app.close();
    }
  });

  test('Check each result first has an ⓘ that says what it means, and closes with Escape', async () => {
    stub();
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      const check = app.page.getByRole('switch', { name: 'Check each result first' });
      await check.waitFor({ timeout: 10_000 });
      expect(await check.isChecked()).toBe(false);
      const info = app.page.getByRole('button', { name: 'What “Check each result first” means' });
      const dialog = app.page.getByRole('dialog', { name: 'Check each result first' });
      // It opens from the keyboard, and Got it closes it.
      await info.focus();
      await app.page.keyboard.press('Enter');
      await dialog.waitFor();
      expect(await dialog.locator('[data-row-info-text]').innerText()).toBe(
        'When this is on, each time their agent reads something under this permission, you see the result first and approve or refuse it. Nothing is shared until you approve. If what you checked changes before their agent collects it, it isn’t sent. Without it, each read is shared straight away.',
      );
      const shot = process.env.EMBASSY_SCREENSHOTS;
      if (shot) await app.page.screenshot({ path: `${shot}/check-each-info.png` });
      await dialog.getByRole('button', { name: 'Got it' }).click();
      await dialog.waitFor({ state: 'hidden' });
      if (shot)
        await app.page.locator('[data-results]').screenshot({ path: `${shot}/check-each-row.png` });
      // A press opens it too, never flipping the switch, and Escape closes it.
      await info.click();
      await dialog.waitFor();
      expect(await check.isChecked()).toBe(false);
      await app.page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await check.isChecked()).toBe(false);
      expect(app.errors).toEqual([]);
    } finally {
      unstub();
      await app.close();
    }
  });

  test('reports the person behind it from the menu, naming the request, and blocks them from the foot (D144)', async () => {
    stub();
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      await app.page.getByRole('button', { name: `More for ${kai.name}` }).click();
      const shot = process.env.EMBASSY_SCREENSHOTS;
      if (shot)
        await app.page.screenshot({ path: `${shot}/request-report-menu.png`, fullPage: true });
      await app.page.getByRole('menuitem', { name: 'Report Kai' }).click();
      const report = app.page.getByRole('dialog', { name: `Report ${kai.name}` });
      await report.getByRole('radio', { name: 'Harassment' }).check();
      await report.getByLabel('Anything to add (optional)').fill('Keeps asking.');
      posted.length = 0;
      await report.getByRole('button', { name: 'Send report' }).click();
      // Also block is ticked to start with: the request ends, and the page leaves for Home.
      await expect
        .poll(() => posted.find((p) => p.path === '/v1/reports')?.body)
        .toEqual({
          request_id: request.id,
          category: 'harassment',
          note: 'Keeps asking.',
          block: true,
        });
      await app.page.waitForURL(`${ORIGIN}/app/home`);

      await app.page.goto(`${ORIGIN}/app/requests/${request.id}`);
      await app.page.getByRole('button', { name: 'Block Kai' }).click();
      const block = app.page.getByRole('dialog', { name: `Block ${kai.name}?` });
      posted.length = 0;
      await block.getByRole('button', { name: 'Block', exact: true }).click();
      await expect
        .poll(() => posted.find((p) => p.path === '/v1/blocks')?.body)
        .toEqual({ handle: kai.handle });
      await app.page.waitForURL(`${ORIGIN}/app/home`);
      expect(app.errors).toEqual([]);
    } finally {
      unstub();
      await app.close();
    }
  });

  test('has no Report or Block for your own agent’s request (D177)', async () => {
    stub();
    API['/v1/requests'] = [
      {
        ...request,
        requester: {
          id: ME.id,
          handle: ME.handle,
          display_name: ME.display_name,
          avatar_url: null,
        },
        agent_name: 'Claude',
      },
    ];
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      await app.page
        .getByRole('button', { name: 'Allow', exact: true })
        .or(app.page.getByRole('button', { name: 'Approve', exact: true }))
        .first()
        .waitFor({ timeout: 10_000 });
      expect(await app.page.getByRole('button', { name: /^More for / }).count()).toBe(0);
      expect(await app.page.getByRole('button', { name: /^Block / }).count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      unstub();
      await app.close();
    }
  });

  test('your own agent’s read asked first says why, that nothing is read yet, and covers this read only (D267)', async () => {
    stub();
    API['/v1/requests'] = [
      {
        ...request,
        requester: {
          id: ME.id,
          handle: ME.handle,
          display_name: ME.display_name,
          avatar_url: null,
        },
        agent_name: 'Claude',
        owner_chooses_expiry: false,
        each_time: true,
        asked_because: {
          tool_id: 'email.search',
          tool: 'Read emails',
          account: 'kai@example.com',
          note: 'It looked high-risk',
        },
      },
    ];
    const app = await open(`/app/requests/${request.id}`, 'light');
    try {
      const note = app.page.locator('[data-each-time]');
      await note.waitFor({ timeout: 10_000 });
      expect((await note.innerText()).replace(/\s+/g, ' ')).toContain(
        'Asked because Read emails is set to Auto on kai@example.com and',
      );
      expect(await note.innerText()).toContain('It looked high-risk.');
      expect(await note.innerText()).toContain(
        'Nothing is read until you allow it, and allowing covers this read only.',
      );
      // No end to choose, and nothing to check after it runs.
      expect(await app.page.locator('[data-how-long]').innerText()).toContain('This read only');
      expect(await app.page.locator('[data-results]').count()).toBe(0);
      expect(app.errors).toEqual([]);
    } finally {
      unstub();
      await app.close();
    }
  });
});

/**
 * A custom connector end to end in Chromium (D232), on a real server: Add a
 * connector → Custom connector opens the portal; a new API key connector and
 * a new OAuth 2 one are saved from the form with no sign-in on the way; each
 * page then connects the maker's account as any connector is connected (the
 * key typed in, or the provider's sign-in and back); and the maker's agent
 * runs both connectors' actions.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { chromium, type Browser as Chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { allowReads, assistantToken, BASE, Browser, setUp, toolCall } from './helpers.ts';
import { goto } from './hydrated.ts';

const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

/** An API with who the account is and a page of items, as the form's starting template reads it. */
const doc = (server: string) =>
  JSON.stringify({
    openapi: '3.1.0',
    servers: [{ url: server }],
    paths: {
      '/me': { get: { operationId: 'get_me' } },
      '/items': {
        get: {
          operationId: 'list_items',
          parameters: [{ name: 'cursor', in: 'query', schema: { type: 'string' } }],
        },
      },
    },
  });

/** The providers: Notes takes a key, Tasks signs in with OAuth 2. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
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
  if (url.href === 'https://docs.example/notes.json')
    return new Response(doc('https://api.notes.example/v1'));
  if (url.href === 'https://docs.example/tasks.json')
    return new Response(doc('https://api.tasks.example'));
  if (url.hostname === 'api.notes.example') {
    if (request.headers.get('authorization') !== 'Bearer notes-key')
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === '/v1/me')
      return Response.json({ id: 'n-1', email: 'olive@notes.example' });
    if (url.pathname === '/v1/items')
      return Response.json({ items: [{ id: 'note-1', name: 'Packing list' }], next_cursor: null });
  }
  if (url.hostname === 'api.tasks.example') {
    if (url.pathname === '/oauth/token') {
      const sent = new URLSearchParams(await request.text());
      if (sent.get('code') !== 'good')
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'tasks-token', token_type: 'Bearer', scope: 'read' });
    }
    if (request.headers.get('authorization') !== 'Bearer tasks-token')
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === '/me') return Response.json({ id: 't-1', email: 'olive@tasks.example' });
    if (url.pathname === '/items')
      return Response.json({ items: [{ id: 'task-1', name: 'Ship M4' }], next_cursor: null });
  }
  return new Response('unexpected', { status: 599 });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let chromiumBrowser: Chromium;
const owner = new Browser(() => app);
/** The owner's agent, let in once. */
let token: string;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: 'test-deploy-secret-0123456789-abcdefghijklmnop',
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(owner);
  const named = await owner.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'olive' }),
  });
  expect(named.status).toBe(200);
  expect((await owner.json('/v1/admin/custom-connectors', { mode: 'on' })).status).toBe(200);
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  await chromiumBrowser?.close();
  await harness.close();
});

/**
 * The owner's signed-in page: requests to the server reach it, and the
 * provider's sign-in page answers at once by sending the browser back to the
 * server with a code, as a person allowing it would.
 */
async function open(
  path: string,
): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await chromiumBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies(
    owner.cookieList().map(([name, value]) => ({ name, value, url: BASE, httpOnly: true })),
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await context.route('https://tasks.example/**', async (route) => {
    const asked = new URL(route.request().url());
    const back = new URL(asked.searchParams.get('redirect_uri')!);
    back.search = new URLSearchParams({
      state: asked.searchParams.get('state')!,
      code: 'good',
    }).toString();
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: `<meta http-equiv="refresh" content="0;url=${back.href.replaceAll('"', '&quot;')}">`,
    });
  });
  await context.route(`${BASE}/**`, async (route) => {
    const request = route.request();
    const response = await app.request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataBuffer() ?? undefined,
    });
    const cookies = { 'set-cookie': response.headers.getSetCookie().join('\n') };
    const location = response.headers.get('location');
    if (
      location &&
      response.status >= 300 &&
      response.status < 400 &&
      request.isNavigationRequest()
    ) {
      const next = new URL(location, request.url()).href.replaceAll('"', '&quot;');
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/html', ...cookies },
        body: `<meta http-equiv="refresh" content="0;url=${next}">`,
      });
      return;
    }
    await route.fulfill({
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), ...cookies },
      body: node.Buffer.from(await response.arrayBuffer()),
    });
  });
  await goto(page, `${BASE}${path}`);
  return { page, errors, close: () => context.close() };
}

/** Fills the form's name, title and document; the starting rule template and who-the-account-is fit both APIs. */
async function fillCommon(page: Page, name: string, title: string, document: string) {
  await page.getByText('@olive/').waitFor();
  await page.getByLabel('Its name, after your username').fill(name);
  await page.getByLabel('Title, as people see it').fill(title);
  await page.getByLabel('Its document’s https address').fill(document);
}

describe('a custom connector, from Add a connector to an agent’s run', { timeout: 90_000 }, () => {
  test('an API key connector is saved, connected with its key, and found by the agent', async () => {
    const { page, errors, close } = await open('/app/connections');
    await page.getByRole('button', { name: 'Add a connector' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a connector' });
    const last = dialog.locator('.pick > *').last();
    expect(await last.innerText()).toBe('Custom connector');
    await last.click();
    await page.getByRole('heading', { name: 'Custom connectors', level: 1 }).waitFor();
    // Part of the app: its places are there.
    expect(
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link').count(),
    ).toBeGreaterThan(1);
    await page.getByRole('link', { name: 'New connector' }).click();
    await fillCommon(page, 'notes', 'Notes', 'https://docs.example/notes.json');
    await page.getByLabel('How accounts sign in').selectOption('api_key');
    await page.getByLabel('What the key is called').fill('Notes token');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    // Saved at once, with no sign-in on the way.
    await page.waitForURL(`${BASE}/app/developers/connectors/%40olive%2Fnotes?saved=1`);
    await page.getByText('Connect your account with its key below').waitFor();
    // A key that does not work connects nothing.
    const key = page.getByLabel('Connect your own Notes account with its Notes token');
    await key.fill('wrong-key');
    await page.getByRole('button', { name: 'Connect your account' }).click();
    await page
      .getByText(/reconnect_required|did not|refused|not work/i)
      .first()
      .waitFor();
    await key.fill('notes-key');
    await page.getByRole('button', { name: 'Connect your account' }).click();
    await page.getByText('Connected olive@notes.example.').waitFor();
    // Their agents read it at once once they allow it (every tool asks by default, D289).
    await allowReads(owner);
    token = await assistantToken(() => app, owner, CLIENT, CALLBACK);
    const ran = await toolCall(() => app, token, 'run_action', {
      action: '@olive/notes.list_items',
      input: {},
    });
    expect(JSON.stringify(ran)).toContain('Packing list');
    expect(errors).toEqual([]);
    await close();
  });

  test('an OAuth 2 connector is saved, connected through the provider’s sign-in, and found by the agent', async () => {
    const { page, errors, close } = await open('/app/developers/new');
    await fillCommon(page, 'tasks', 'Tasks', 'https://docs.example/tasks.json');
    await page.getByLabel('Authorize address').fill('https://tasks.example/oauth/authorize');
    await page.getByLabel('Token address').fill('https://api.tasks.example/oauth/token');
    await page.getByLabel('Client ID').fill('tasks-client');
    await page.getByLabel('Client secret').fill('tasks-secret');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForURL(`${BASE}/app/developers/connectors/%40olive%2Ftasks?saved=1`);
    await page.getByText('Connect your account below to try its sign-in').waitFor();
    await page.getByRole('button', { name: 'Connect your account' }).click();
    // To the provider and back: the account is connected.
    await page.waitForURL((url) => url.origin === BASE && url.pathname === '/app/connections', {
      timeout: 30_000,
    });
    await page.waitForLoadState('networkidle');
    const accounts = await (await owner.request('/v1/connections')).text();
    expect(accounts).toContain('olive@tasks.example');
    expect(accounts).toContain('olive@notes.example');
    await allowReads(owner);
    const ran = await toolCall(() => app, token, 'run_action', {
      action: '@olive/tasks.list_items',
      input: {},
    });
    expect(JSON.stringify(ran)).toContain('Ship M4');
    // Both show on the Connectors page as any account does.
    await goto(page, `${BASE}/app/connections`);
    await page.getByText('olive@tasks.example').first().waitFor();
    await page.getByText('olive@notes.example').first().waitFor();
    expect(errors).toEqual([]);
    await close();
  });
});

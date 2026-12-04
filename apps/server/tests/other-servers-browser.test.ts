/**
 * The web app here signing in to another Embassy server and using it from the
 * browser (D152), in Chromium with each server's own Content Security Policy:
 * Use another server, that server's own sign-in page, back here with the code,
 * the other server's Home through its API, and signing out of it.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { chromium, type Browser as Chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET } from './helpers.ts';
import { goto, hydrated } from './hydrated.ts';

const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

const ACME = 'https://acme.example.com';
const ACME_ADMIN = { name: 'Ann', email: 'ann@acme.example', password: 'acme-password-1' };

let here: Awaited<ReturnType<typeof testStorage>>;
let there: Awaited<ReturnType<typeof testStorage>>;
let home: Hono;
let acme: Hono;
let chromiumBrowser: Chromium;

const platform = {
  fetch: async () => new Response('unexpected', { status: 599 }),
  fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
};

beforeAll(async () => {
  here = await testStorage();
  there = await testStorage();
  ({ app: home } = await createEmbassy({ secret: SECRET, storage: here.storage, platform }));
  // Acme lets the web app here sign in.
  ({ app: acme } = await createEmbassy({
    secret: SECRET,
    storage: there.storage,
    platform,
    clients: { webApps: [BASE] },
  }));
  const homeAdmin = new Browser(() => home);
  expect(
    (
      await homeAdmin.json('/setup', {
        secret: SECRET,
        publicUrl: BASE,
        name: 'Ada',
        email: 'ada@example.com',
        password: 'admin-password-1',
      })
    ).status,
  ).toBe(200);
  const acmeAdmin = new Browser(() => acme, ACME);
  expect(
    (await acmeAdmin.json('/setup', { secret: SECRET, publicUrl: ACME, ...ACME_ADMIN })).status,
  ).toBe(200);
  expect((await acmeAdmin.signIn(ACME_ADMIN.email, ACME_ADMIN.password)).status).toBe(200);
  const chosen = await acmeAdmin.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'ann' }),
  });
  expect(chosen.status).toBe(200);
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  await chromiumBrowser?.close();
  await here.close();
  await there.close();
});

/** A page whose requests reach the server here or Acme, by address. */
async function open(
  path: string,
): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await chromiumBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  for (const [origin, app] of [
    [BASE, () => home],
    [ACME, () => acme],
  ] as const)
    await context.route(`${origin}/**`, async (route) => {
      const request = route.request();
      const response = await app().request(request.url(), {
        method: request.method(),
        headers: await request.allHeaders(),
        body: request.postDataBuffer() ?? undefined,
      });
      // Each cookie its own line, as Playwright takes several.
      const cookies = { 'set-cookie': response.headers.getSetCookie().join('\n') };
      // Playwright doesn't route where a fulfilled redirect leads, so a page's
      // redirect is followed by the page itself, with its cookies kept.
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

describe('using another server from the web app here', { timeout: 60_000 }, () => {
  test('signs in on that server’s own page, shows its account, and signs out of it', async () => {
    const { page, errors, close } = await open('/app/home');
    await page.getByRole('link', { name: 'Use another server' }).click();
    await page.getByLabel('Server address').fill('acme.example.com');
    await page.getByRole('button', { name: 'Continue' }).click();
    // Acme's own sign-in page.
    await page.waitForURL(`${ACME}/app/login**`, { timeout: 20_000 });
    await hydrated(page);
    await page.getByLabel('Email').fill(ACME_ADMIN.email);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Password').fill(ACME_ADMIN.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    // Back here, as Ann on Acme.
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    await hydrated(page);
    // The server chip names Acme, and its menu offers this server and Acme (D185).
    await page.getByRole('button', { name: 'Server: acme.example.com' }).click();
    const servers = page.getByRole('group', { name: 'Servers' });
    await expect.poll(() => servers.getByRole('button').count()).toBe(2);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Your account' }).click();
    await expect.poll(() => page.getByText('@ann on acme.example.com').count()).toBe(1);
    // Acme's session is in this tab only, never a cookie here.
    const cookies = (await page.context().cookies(`${BASE}/app/home`)).map((cookie) => cookie.name);
    expect(cookies).toContain('embassy_server');
    expect(cookies.some((name) => name.startsWith('better-auth'))).toBe(false);
    await page.getByRole('button', { name: 'Sign out of acme.example.com' }).click();
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    await expect.poll(() => page.getByRole('link', { name: 'Use another server' }).count()).toBe(1);
    expect(
      (await page.context().cookies(`${BASE}/app/home`)).map((cookie) => cookie.name),
    ).not.toContain('embassy_servers');
    expect(errors).toEqual([]);
    await close();
  });
});

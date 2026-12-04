/**
 * Another server's key changed (D205), as an admin sees it in the web app:
 * the home page says so, and Trust new key makes it the pinned one.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { chromium, type Browser as Chromium } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';
import { goto, hydrated } from './hydrated.ts';

const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let chromiumBrowser: Chromium;
const admin = new Browser(() => app);
const shots = node.process.env.EMBASSY_SCREENSHOTS;
/** Nothing here calls out; a call that does is answered as unexpected. */
const unexpected = async () => new Response('unexpected', { status: 599 });

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: unexpected, fetchClientMetadata: unexpected },
  }));
  await setUp(admin);
  const chosen = await admin.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'ada' }),
  });
  expect(chosen.status).toBe(200);
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  for (const context of chromiumBrowser?.contexts() ?? [])
    await context.unrouteAll({ behavior: 'ignoreErrors' });
  await chromiumBrowser?.close();
  await harness.close();
});

test(
  "the admin's home says another server's key changed, and Trust new key trusts it",
  { timeout: 120_000 },
  async () => {
    const peers = harness.storage.system.peerKeys;
    const seen = new Date(Date.now() - 5 * 60_000);
    await peers.pin('acme', 'k1', 'pub-1', seen);
    await peers.refuse('acme', 'k2', 'pub-2', seen);

    const context = await chromiumBrowser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await context.route(`${BASE}/**`, async (route) => {
      const request = route.request();
      const response = await app.request(request.url(), {
        method: request.method(),
        headers: await request.allHeaders(),
        body: request.postDataBuffer() ?? undefined,
      });
      await route.fulfill({
        status: response.status,
        headers: {
          ...Object.fromEntries(response.headers),
          'set-cookie': response.headers.getSetCookie().join('\n'),
        },
        body: node.Buffer.from(await response.arrayBuffer()),
      });
    });
    await goto(page, `${BASE}/app/login`);
    const form = page.getByRole('form', { name: 'Sign in' });
    await form.getByLabel('Email').fill(ADMIN.email);
    await form.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Password').fill(ADMIN.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    await hydrated(page);

    const notice = page.locator('[data-server-keys]');
    await expect
      .poll(() => notice.textContent(), { timeout: 20_000 })
      .toContain('acme’s key changed.');
    if (shots) {
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${shots}/server-key-changed.png` });
    }
    await notice.getByRole('button', { name: 'Trust new key' }).click();
    await expect.poll(() => notice.count(), { timeout: 20_000 }).toBe(0);
    expect((await peers.keys('acme')).map((k) => [k.kid, k.status])).toEqual([['k2', 'pinned']]);
  },
);

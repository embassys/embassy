/**
 * In Chromium: signing out on the account page leaves nothing of the app's in
 * sessionStorage or localStorage but the ask to join as a device (D228), and
 * an emailed code (D226) is typed in lower case with a dash in eight boxes.
 */
import { RESEND_ENDPOINT } from '@embassys/mail';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import {
  chromium,
  type Browser as Chromium,
  type BrowserContext,
  type Page,
} from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';
import { goto } from './hydrated.ts';

const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let chromiumBrowser: Chromium;
let context: BrowserContext;
let page: Page;
const errors: string[] = [];
const emails: { to: string[]; text: string }[] = [];

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async (input: Request | string | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href !== RESEND_ENDPOINT) return new Response('unexpected', { status: 599 });
        emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
        return Response.json({ id: `m${emails.length}` });
      },
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
    },
  }));
  const admin = new Browser(() => app);
  await setUp(admin);
  // The account page, past choosing a username.
  const chosen = await admin.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'ada' }),
  });
  expect(chosen.status).toBe(200);
  expect(
    (await admin.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <a@example.com>' }))
      .status,
  ).toBe(200);
  expect((await admin.json('/v1/admin/email-codes/on', {})).status).toBe(200);
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
  context = await chromiumBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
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
});
afterAll(async () => {
  await context?.unrouteAll({ behavior: 'ignoreErrors' });
  await chromiumBrowser?.close();
  await harness.close();
});

/** In the page: its two storages (this file's types name no DOM). */
type Page2 = Record<
  'sessionStorage' | 'localStorage',
  Record<string, string> & {
    setItem(key: string, value: string): void;
  }
>;
/** Everything in the page's two storages. */
const stored = () =>
  page.evaluate(() => {
    const { sessionStorage, localStorage } = globalThis as unknown as Page2;
    return {
      session: Object.fromEntries(Object.entries(sessionStorage)),
      local: Object.fromEntries(Object.entries(localStorage)),
    };
  });

describe('signing out in the web app', { timeout: 90_000 }, () => {
  test('an emailed code is taken in lower case, with a dash', async () => {
    await goto(page, `${BASE}/app/login`);
    const form = page.getByRole('form', { name: 'Sign in' });
    await form.getByLabel('Email').fill(ADMIN.email);
    await form.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: 'Email me a code instead' }).click();
    const field = page.getByLabel('Code', { exact: true });
    await field.waitFor();
    expect(await field.getAttribute('inputmode')).toBe('text');
    expect(await field.getAttribute('autocapitalize')).toBe('characters');
    expect(await field.getAttribute('autocomplete')).toBe('one-time-code');
    expect(await field.getAttribute('maxlength')).toBe('8');
    expect(await page.locator('.code-boxes.eight .boxes > i:not(.gap)').count()).toBe(8);
    const code = emails
      .findLast((e) => e.to.includes(ADMIN.email))!
      .text.match(/^([2-9A-HJKMNP-Z]{8})$/m)![1]!;
    await field.focus();
    // The eighth character sends the form.
    await page.keyboard.type(`${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase());
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
  });

  test('leaves nothing in sessionStorage or localStorage but the ask to join', async () => {
    await goto(page, `${BASE}/app/account`);
    await page.getByRole('button', { name: 'Sign out' }).waitFor();
    await page.evaluate(() => {
      const { sessionStorage, localStorage } = globalThis as unknown as Page2;
      sessionStorage.setItem('embassy.sign-in.email', 'admin@example.com');
      sessionStorage.setItem('embassy.server-session:https://other.example', '{"token":"t"}');
      localStorage.setItem('aws_waf_token_challenge_attempts', '1');
      localStorage.setItem('embassy.guide', '{}');
      localStorage.setItem('embassy.join', 'a-passkey-id');
    });
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/app\/login/, { timeout: 20_000 });
    await page.waitForLoadState('networkidle');
    expect(await stored()).toEqual({ session: {}, local: { 'embassy.join': 'a-passkey-id' } });
    expect(errors).toEqual([]);
  });
});

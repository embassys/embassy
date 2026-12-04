/**
 * Two-step sign-in and passkeys in the web app (D192), in Chromium with a
 * virtual authenticator: adding a passkey on the account page and signing in
 * with it, then turning on two-step sign-in with an authenticator app's code
 * and signing in with a password and the code after it.
 */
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
import { totp } from './totp.ts';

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
const shots = node.process.env.EMBASSY_SCREENSHOTS;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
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
  // A passkey on this "device": Chromium's virtual authenticator, which
  // always verifies its user.
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  });
});
afterAll(async () => {
  // The last page may still be loading, such as the home page after a sign-in.
  await context?.unrouteAll({ behavior: 'ignoreErrors' });
  await chromiumBrowser?.close();
  await harness.close();
});

async function signInWithPassword() {
  await goto(page, `${BASE}/app/login`);
  const form = page.getByRole('form', { name: 'Sign in' });
  await form.getByLabel('Email').fill(ADMIN.email);
  await form.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function signOut() {
  await context.clearCookies();
}

describe('two-step sign-in and passkeys in the web app', { timeout: 90_000 }, () => {
  test('a passkey added on the account page signs in', async () => {
    await signInWithPassword();
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    await goto(page, `${BASE}/app/account`);
    await page.locator('[data-passkeys]').click();
    const dialog = page.getByRole('dialog', { name: 'Passkeys' });
    await dialog.getByRole('button', { name: 'Add a passkey' }).click();
    await expect.poll(() => dialog.getByRole('button', { name: 'Remove' }).count()).toBe(1);
    if (shots) await page.screenshot({ path: `${shots}/account-passkeys.png` });
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => page.locator('[data-passkeys] .hdue').textContent()).toBe('1');

    // The browser offers the passkey once the email field is focused, not as
    // the page opens; the virtual authenticator takes the offer at once.
    await signOut();
    await goto(page, `${BASE}/app/login`);
    await page.waitForLoadState('networkidle');
    expect((await context.cookies()).some((cookie) => cookie.name.includes('passkey'))).toBe(false);
    await page.getByLabel('Email').focus();
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });

    // A browser that offers no passkeys in its autofill, from here on: the
    // button in the email field.
    await signOut();
    await context.addInitScript(() => {
      // In the page, where PublicKeyCredential exists; this file's types don't name it.
      (
        globalThis as unknown as Record<string, { isConditionalMediationAvailable?: unknown }>
      ).PublicKeyCredential!.isConditionalMediationAvailable = async () => false;
    });
    await goto(page, `${BASE}/app/login`);
    if (shots) await page.screenshot({ path: `${shots}/login-passkey.png`, fullPage: true });
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    expect(errors).toEqual([]);
  });

  test('two-step sign-in turns on with the app’s code, then asks for it after the password', async () => {
    await goto(page, `${BASE}/app/account`);
    await page.locator('[data-two-step]').click();
    const dialog = page.getByRole('dialog', { name: 'Two-step sign-in' });
    await dialog.getByLabel('Your password').fill(ADMIN.password);
    await dialog.getByRole('button', { name: 'Set up' }).click();
    const key = (await dialog.locator('.totp-key').textContent())!.replace(/\s+/g, '');
    expect(
      await dialog.getByRole('list', { name: 'Backup codes' }).getByRole('listitem').count(),
    ).toBe(10);
    if (shots) await page.screenshot({ path: `${shots}/account-two-step-setup.png` });
    const uri = `otpauth://totp/x?secret=${key}`;
    await dialog.getByLabel('Code from your app').fill(await totp(uri));
    await dialog.getByRole('button', { name: 'Turn on' }).click();
    await expect.poll(() => page.locator('[data-two-step] .hdue').textContent()).toBe('On');

    await signOut();
    await signInWithPassword();
    const step = page.getByRole('form', { name: 'Two-step sign-in' });
    await step.getByLabel('Code from your app').waitFor();
    if (shots) await page.screenshot({ path: `${shots}/login-second-step.png`, fullPage: true });
    // The sixth digit sends the code.
    await step.getByLabel('Code from your app').fill('000000');
    await step.getByRole('alert').or(step.locator('.notice')).first().waitFor();
    expect(page.url()).toContain('/app/login');
    await step.getByLabel('Code from your app').fill(await totp(uri));
    await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
    expect(errors).toEqual([]);
  });
});

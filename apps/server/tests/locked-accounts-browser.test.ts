/**
 * Locking accounts in the web app (D201), in Chromium with virtual
 * authenticators that give a PRF output: the account page makes the secret
 * key and locks the accounts with this browser's passkey as the first
 * device; an assistant's sign-in is approved on the consent page with the
 * passkey, which unlocks the accounts for it at once; another browser joins
 * with the secret key typed in.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import {
  b64url,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  openAccountKey,
  parseSecret,
  rootOf,
  sealTo,
  signInCode,
  vouch,
} from '@embassys/keys';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import {
  chromium,
  devices as phones,
  type Browser as Chromium,
  type BrowserContext,
  type Page,
} from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import {
  ADMIN,
  allowReads,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';
import { goto, hydrated } from './hydrated.ts';

const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const MCP = `${BASE}/mcp`;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let chromiumBrowser: Chromium;
const admin = new Browser(() => app);
const errors: string[] = [];
const shots = node.process.env.EMBASSY_SCREENSHOTS;
/** The Google API's calls, by the token they carried. */
const used: string[] = [];
/** Where the assistant's sign-in came back to. */
let callback: URL | null = null;
let secretKey = '';

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = request.url.split('?')[0]!;
  if (url === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: 'acct_1',
      refresh_token: 'refresh_1',
      expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/calendar.readonly',
    });
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
    return Response.json({ sub: 'g-ada', email: 'ada@gmail.com' });
  if (new URL(url).hostname === 'www.googleapis.com') {
    used.push(request.headers.get('authorization') ?? '');
    return Response.json({ items: [] });
  }
  return new Response('unexpected', { status: 599 });
}

/** A browser of the person's own: its pages served by the app, with a passkey authenticator of its own. */
async function newBrowser(
  options: Parameters<Chromium['newContext']>[0] = { viewport: { width: 1280, height: 900 } },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromiumBrowser.newContext(options);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await context.route('https://client.example/**', async (route) => {
    callback = new URL(route.request().url());
    await route.fulfill({ status: 200, headers: { 'content-type': 'text/html' }, body: 'back' });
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
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
    },
  });
  return { context, page };
}

async function signIn(page: Page) {
  await goto(page, `${BASE}/app/login`);
  const form = page.getByRole('form', { name: 'Sign in' });
  await form.getByLabel('Email').fill(ADMIN.email);
  await form.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${BASE}/app/home`, { timeout: 20_000 });
  await hydrated(page);
}

/** A screenshot once the dialog has finished opening. */
async function shot(page: Page, name: string) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/${name}.png` });
}

async function keys() {
  return (await (await admin.request('/v1/keys')).json()) as {
    root: { locked_at: string | null } | null;
    devices: { name: string }[];
  };
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
  }));
  await setUp(admin);
  const chosen = await admin.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'ada' }),
  });
  expect(chosen.status).toBe(200);
  const saved = await admin.json('/v1/admin/connectors/google', {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(saved.status).toBe(200);
  const start = await admin.json('/v1/connections/google/start', {});
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  const state = new URL(url).searchParams.get('state')!;
  await admin.request(`/v1/connections/google/callback?state=${state}&code=c`);
  // Their agents read it at once (every tool asks by default, D289).
  await allowReads(admin);
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  for (const context of chromiumBrowser?.contexts() ?? [])
    await context.unrouteAll({ behavior: 'ignoreErrors' });
  await chromiumBrowser?.close();
  await harness.close();
});

describe('locking accounts in the web app', { timeout: 120_000 }, () => {
  let first: { context: BrowserContext; page: Page };

  test('the account page makes the secret key and locks the accounts with a passkey', async () => {
    first = await newBrowser();
    const { page } = first;
    await signIn(page);
    await goto(page, `${BASE}/app/account`);
    await expect
      .poll(() => page.locator('[data-lock] .hdue').textContent(), { timeout: 20_000 })
      .toBe('Off');
    await page.locator('[data-lock]').click();
    const dialog = page.getByRole('dialog', { name: 'Advanced protection' });
    if (shots) await shot(page, 'lock-intro');
    await dialog.getByRole('button', { name: 'Get a secret key' }).click();
    secretKey = (await dialog.getByLabel('Your secret key').textContent())!;
    expect(secretKey.replace(/\s/g, '')).toMatch(/^[0-9A-Z]{32}$/);
    const lock = dialog.getByRole('button', { name: 'Turn on with passkey' });
    expect(await lock.isDisabled()).toBe(true);
    if (shots) await shot(page, 'lock-secret-key');
    await dialog.getByLabel('I saved my secret key').check();
    // No passkey yet: one is added on this device, then used.
    await lock.click();
    // Two passkey prompts, the root and the lock: longer than a poll's second on a busy machine.
    await expect
      .poll(() => page.locator('[data-lock] .hdue').textContent(), { timeout: 20_000 })
      .toBe('On');
    const kept = await keys();
    expect(kept.root?.locked_at).toEqual(expect.any(String));
    expect(kept.devices).toHaveLength(1);
    // The server never sees the secret.
    const dump = JSON.stringify(
      await Promise.all(
        ['root_keys', 'device_keys', 'account_keys', 'account_copies', 'passkey'].map(
          async (table) => await harness.db.execute(`select * from ${table}`),
        ),
      ),
    );
    expect(dump).not.toContain(secretKey.replace(/\s/g, ''));
    await page.locator('[data-lock]').click();
    if (shots) await shot(page, 'lock-on');
    expect(errors).toEqual([]);
  });

  test('an assistant approved with the passkey reads the locked account at once', async () => {
    const { page } = first;
    const verifier = randomToken(48);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(verifier),
      code_challenge_method: 'S256',
      resource: MCP,
    });
    await page.goto(`${BASE}/api/auth/oauth2/authorize?${params}`);
    await page.locator('[data-locked]').waitFor({ timeout: 20_000 });
    if (shots) await page.screenshot({ path: `${shots}/consent-locked.png`, fullPage: true });
    await page.getByRole('button', { name: 'Connect with passkey' }).click();
    await expect
      .poll(() => callback?.searchParams.get('code') ?? null, { timeout: 20_000 })
      .not.toBeNull();
    const exchanged = await app.request(`${BASE}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback!.searchParams.get('code')!,
        redirect_uri: CALLBACK,
        client_id: CLIENT,
        code_verifier: verifier,
        resource: MCP,
      }),
    });
    expect(exchanged.status).toBe(200);
    const { access_token: token } = (await exchanged.json()) as { access_token: string };
    used.length = 0;
    const read = await app.request(MCP, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_calendar', arguments: { show_titles: true } },
      }),
    });
    expect(await read.text()).not.toContain('locked');
    expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));
    expect(errors).toEqual([]);
  });

  test('another browser joins with the secret key typed in', async () => {
    const { page } = await newBrowser();
    await signIn(page);
    await goto(page, `${BASE}/app/account`);
    await page.locator('[data-lock]').click();
    const dialog = page.getByRole('dialog', { name: 'Advanced protection' });
    // A typo is caught before anything is tried: one character changed.
    const typed = secretKey.replace(/\s/g, '');
    const typo = `${typed.slice(0, -1)}${typed.endsWith('0') ? '1' : '0'}`;
    await dialog.getByLabel('Your secret key').fill(typo);
    await dialog.getByRole('button', { name: 'Add this browser' }).click();
    // The dialog's words, so a failure shows what it said instead.
    await expect
      .poll(() => dialog.textContent(), { timeout: 20_000 })
      .toContain('Check your secret key');
    expect(await keys()).toMatchObject({ devices: [expect.anything()] });
    await dialog.getByLabel('Your secret key').fill(secretKey.toLowerCase());
    await dialog.getByRole('button', { name: 'Add this browser' }).click();
    await expect.poll(async () => (await keys()).devices.length, { timeout: 20_000 }).toBe(2);
    expect(errors).toEqual([]);
  });

  test("someone else's request is approved with the passkey, and their agent reads the account (D202)", async () => {
    const { page } = first;
    const max = new Browser(() => app);
    const link = await linkOf(
      await admin.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
    );
    await max.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Max',
      password: 'member-password-1',
    });
    expect((await max.signIn('max@example.com', 'member-password-1')).status).toBe(200);
    const token = await assistantToken(() => app, max, CLIENT, CALLBACK);
    const ask = () =>
      toolCall(() => app, token, 'read_calendar', { target: 'ada', show_titles: true });
    expect(await ask()).toMatchObject({ status: 'waiting' });
    const [request] = (await (
      await admin.request('/v1/requests?role=owner&status=pending')
    ).json()) as { id: string }[];

    await goto(page, `${BASE}/app/requests/${request!.id}`);
    const approve = page.getByRole('button', { name: 'Approve with passkey' });
    await approve.waitFor({ timeout: 20_000 });
    if (shots) await page.screenshot({ path: `${shots}/request-passkey.png`, fullPage: true });
    await approve.click();
    await expect
      .poll(
        async () =>
          (
            (await (
              await admin.request('/v1/requests?role=owner&status=pending')
            ).json()) as unknown[]
          ).length,
        { timeout: 20_000 },
      )
      .toBe(0);
    used.length = 0;
    expect(JSON.stringify(await ask())).not.toContain('locked');
    expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));
    expect(errors).toEqual([]);
  });

  test('a new browser asks, and a device approves it with the code it shows (D206)', async () => {
    const third = await newBrowser();
    await signIn(third.page);
    await goto(third.page, `${BASE}/app/account`);
    await third.page.locator('[data-lock]').click();
    const asking = third.page.getByRole('dialog', { name: 'Advanced protection' });
    await asking.getByRole('button', { name: 'approve it from another device' }).click();
    const shown = asking.getByLabel('Code to type on your other device');
    await expect
      .poll(async () => (await shown.textContent())?.length ?? 0, { timeout: 20_000 })
      .toBe(6);
    const code = (await shown.textContent())!;
    if (shots) await shot(third.page, 'join-waiting');
    // The asking browser does not offer to approve itself.
    await goto(third.page, `${BASE}/app/home`);
    await third.page.locator('[data-server-keys], h1').first().waitFor({ timeout: 20_000 });
    expect(await third.page.locator('[data-device-join]').count()).toBe(0);
    await goto(third.page, `${BASE}/app/account`);
    await third.page.locator('[data-lock]').click();

    const { page } = first;
    await goto(page, `${BASE}/app/home`);
    await page.locator('[data-device-join]').waitFor({ timeout: 20_000 });
    if (shots) await shot(page, 'join-notice');
    await page.locator('[data-device-join]').getByRole('button', { name: 'Approve' }).click();
    const approve = page.getByRole('dialog', { name: /^Approve / });
    const wrong = code === '000000' ? '111111' : '000000';
    await approve.getByLabel(/^Code shown on/).fill(wrong);
    await approve.getByRole('button', { name: 'Approve with passkey' }).click();
    await expect.poll(() => approve.textContent(), { timeout: 20_000 }).toContain('isn’t the code');
    expect((await keys()).devices).toHaveLength(2);
    await approve.getByLabel(/^Code shown on/).fill(`${code.slice(0, 3)} ${code.slice(3)}`);
    if (shots) await shot(page, 'join-approve');
    await approve.getByRole('button', { name: 'Approve with passkey' }).click();
    await expect.poll(async () => (await keys()).devices.length, { timeout: 20_000 }).toBe(3);
    expect((await keys()) as unknown).toMatchObject({ join: null });
    // The new browser sees it was approved, and opens the secret with its own passkey.
    await expect
      .poll(() => third.page.getByRole('dialog', { name: 'Advanced protection' }).count(), {
        timeout: 20_000,
      })
      .toBe(0);
    expect(errors).toEqual([]);
  });

  test('a new secret key replaces the old one, which then adds no browser (D207)', async () => {
    const { page } = first;
    const before = (await (await admin.request('/v1/keys')).json()) as {
      root: { vouch_public_key: string };
    };
    await goto(page, `${BASE}/app/account`);
    await page.locator('[data-lock]').click();
    const dialog = page.getByRole('dialog', { name: 'Advanced protection' });
    if (shots) await shot(page, 'replace-start');
    await dialog.getByRole('button', { name: 'Get a new one' }).click();
    const fresh = (await dialog.getByLabel('Your secret key').textContent())!;
    await dialog.getByLabel('I saved my secret key').check();
    if (shots) await shot(page, 'replace-secret');
    await dialog.getByRole('button', { name: 'Replace with passkey' }).click();
    await expect.poll(() => dialog.count(), { timeout: 20_000 }).toBe(0);
    const after = (await (await admin.request('/v1/keys')).json()) as {
      root: { vouch_public_key: string; locked_at: string | null };
    };
    expect(after.root.vouch_public_key).not.toBe(before.root.vouch_public_key);
    expect(after.root.locked_at).toEqual(expect.any(String));

    // Another browser: the old key is refused, the new one adds it.
    const { page: next } = await newBrowser();
    await signIn(next);
    await next.goto(`${BASE}/app/account`);
    await next.locator('[data-lock]').click();
    const adding = next.getByRole('dialog', { name: 'Advanced protection' });
    await adding.getByLabel('Your secret key').fill(secretKey);
    await adding.getByRole('button', { name: 'Add this browser' }).click();
    await expect
      .poll(() => adding.textContent(), { timeout: 20_000 })
      .toContain('isn’t your secret key');
    await adding.getByLabel('Your secret key').fill(fresh);
    await adding.getByRole('button', { name: 'Add this browser' }).click();
    await expect.poll(async () => (await keys()).devices.length, { timeout: 20_000 }).toBe(4);
    secretKey = fresh;
    expect(errors).toEqual([]);
  });

  test('an agent signing in on a browser that is no device is approved on the phone (D231)', async () => {
    // The person's phone app becomes one of their devices.
    const { id: userId } = (await (await admin.request('/v1/me')).json()) as { id: string };
    const secret = await parseSecret(secretKey);
    const root = await rootOf(secret);
    const credentialId = 'app-iphone';
    const phoneKey = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
    const added = await admin.json('/v1/keys/devices', {
      kind: 'app',
      credential_id: credentialId,
      name: 'iPhone',
      public_key: phoneKey.publicKey,
      vouch: await vouch(
        root,
        deviceStatement({ userId, credentialId, publicKey: phoneKey.publicKey }),
      ),
      root_copy: await sealTo(
        phoneKey.publicKey,
        new TextEncoder().encode(secret),
        contexts.device(userId, credentialId),
      ),
    });
    expect(added.status, await added.clone().text()).toBe(201);

    const verifier = randomToken(48);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(verifier),
      code_challenge_method: 'S256',
      resource: MCP,
    });
    const authorize = `${BASE}/api/auth/oauth2/authorize?${params}`;
    if (shots) {
      // The same page on a laptop: the number, and no button to open an app.
      const laptop = await newBrowser();
      await signIn(laptop.page);
      await laptop.page.goto(authorize);
      await laptop.page.locator('[data-sign-in-code]').waitFor({ timeout: 20_000 });
      expect(await laptop.page.locator('[data-open-app]').count()).toBe(0);
      await laptop.page.screenshot({ path: `${shots}/consent-phone-laptop.png`, fullPage: true });
      await laptop.context.close();
    }
    // The agent's sign-in window, on the phone itself.
    const { page } = await newBrowser(phones['iPhone 15']);
    await signIn(page);
    callback = null;
    await page.goto(authorize);
    const shown = page.locator('[data-sign-in-code]');
    await shown.waitFor({ timeout: 20_000 });
    const open = page.locator('[data-open-app]');
    expect(await open.getAttribute('href')).toBe(
      `com.embassys.ios://sign-in?server=${encodeURIComponent(BASE)}`,
    );
    if (shots) await page.screenshot({ path: `${shots}/consent-phone.png`, fullPage: true });

    // The phone: reads the ask, checks the number typed, and hands the account keys over.
    const { ask } = (await (await admin.request('/v1/keys/sign-in')).json()) as {
      ask: { client_name: string; public_key: string };
    };
    expect(ask.client_name).toBe('Example Agent');
    expect(await shown.textContent()).toBe(await signInCode({ userId, publicKey: ask.public_key }));
    const { accounts } = (await (await admin.request('/v1/keys/accounts')).json()) as {
      accounts: { connection_id: string; account_key: string }[];
    };
    expect(accounts.length).toBeGreaterThan(0);
    const handed = await Promise.all(
      accounts.map(async (account) => ({
        connection_id: account.connection_id,
        account_key: b64url(
          await openAccountKey(
            root,
            account.account_key,
            contexts.account(userId, account.connection_id),
          ),
        ),
      })),
    );
    const answered = await admin.json('/v1/keys/sign-in/answer', {
      public_key: ask.public_key,
      answer: await sealTo(
        ask.public_key,
        new TextEncoder().encode(JSON.stringify(handed)),
        contexts.signIn(userId, ask.public_key),
      ),
    });
    expect(answered.status, await answered.clone().text()).toBe(204);

    // The sign-in window finishes by itself, and the agent reads the locked account.
    await expect
      .poll(() => callback?.searchParams.get('code') ?? null, { timeout: 20_000 })
      .not.toBeNull();
    const exchanged = await app.request(`${BASE}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback!.searchParams.get('code')!,
        redirect_uri: CALLBACK,
        client_id: CLIENT,
        code_verifier: verifier,
        resource: MCP,
      }),
    });
    expect(exchanged.status).toBe(200);
    const { access_token: token } = (await exchanged.json()) as { access_token: string };
    used.length = 0;
    expect(
      JSON.stringify(await toolCall(() => app, token, 'read_calendar', { show_titles: true })),
    ).not.toContain('locked');
    expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));
    // The ask is gone once handed over.
    expect(
      ((await (await admin.request('/v1/keys/sign-in')).json()) as { ask: unknown }).ask,
    ).toBeNull();
    expect(errors).toEqual([]);
  });
});

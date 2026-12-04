/**
 * The web app against this server, in Chromium: the owner ends a permission
 * sooner from You share and the person using it asks for longer from Shared with you,
 * through the app's own dialogs and the server's `PATCH /v1/grants/{id}` and
 * `POST /v1/grants/{id}/extend`, with nothing stubbed but Google. Also the
 * Google setup guide's connect, which must reach Google under the app's CSP.
 */
import { Keyring } from '@embassys/core';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { chromium, type Browser as Chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';
import { goto } from './hydrated.ts';

/** Node's globals, which the server's code is not typed with. */
const node = globalThis as unknown as {
  process: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): Uint8Array };
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let chromiumBrowser: Chromium;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let ownerId: string;
let memberId: string;
let accountId: string;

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
  await setUp(owner);
  await owner.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  // Both have chosen their usernames, so the app opens the page rather than asking for one.
  for (const [person, handle] of [
    [owner, 'ada'],
    [member, 'max'],
  ] as const) {
    const chosen = await person.request('/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle }),
    });
    expect(chosen.status).toBe(200);
  }
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  memberId = ((await (await member.request('/v1/me')).json()) as { id: string }).id;
  accountId = (
    await harness.storage.system.connections.save({
      ownerId: idOf('user', ownerId),
      connector: 'google',
      subject: 'g-1',
      label: 'owner@gmail.com',
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: 'sealed',
      refreshToken: null,
      expiresAt: null,
    })
  ).id;
  const executablePath = node.process.env.CHROMIUM_PATH;
  chromiumBrowser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  await chromiumBrowser?.close();
  await harness.close();
});

/** The member's calendar permission from the owner, approved for 30 days. */
async function granted(): Promise<string> {
  const { permission } = await harness.storage.system.permissions.request(
    {
      ownerId: idOf('user', ownerId),
      holderId: idOf('user', memberId),
      capability: 'calendar.events',
      terms: { scope: { from: null, to: null, titles: true } },
      termsKey: crypto.randomUUID(),
      purpose: 'Find a time for lunch',
      requestedBy: null,
      requestExpiresAt: new Date(Date.now() + 86_400_000),
      askedUntil: null,
    },
    new Date(),
  );
  const approved = await owner.json(`/v1/requests/${permission.id}/approve`, {
    guardrails: { before_release: false },
    bindings: { calendars: ['primary'] },
    connection_ids: [accountId],
    validity_days: 30,
  });
  expect(approved.status).toBe(201);
  return permission.id;
}

/** Opens a page of the app as a person, with every request answered by the server itself. */
async function open(person: Browser, path: string) {
  const context = await chromiumBrowser.newContext({
    viewport: { width: 1280, height: 900 },
    // UTC has no clock change, so "In a week" always ends under 8 days out.
    timezoneId: 'UTC',
  });
  await context.addCookies(
    person.cookieList().map(([name, value]) => ({ name, value, url: BASE })),
  );
  const page: Page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(`${BASE}/**`, async (route) => {
    const request = route.request();
    const response = await app.request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataBuffer() ?? undefined,
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: node.Buffer.from(await response.arrayBuffer()),
    });
  });
  await goto(page, `${BASE}${path}`);
  await page.waitForLoadState('networkidle');
  return { page, errors, close: () => context.close() };
}

const grant = async (person: Browser, id: string) =>
  (await (await person.request(`/v1/grants/${id}`)).json()) as {
    valid_until: string | null;
    extension_request_id: string | null;
  };

describe('a request in the app', { timeout: 30_000 }, () => {
  test('names who asks by the address they sign in with, beside their name (D139)', async () => {
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId: idOf('user', ownerId),
        holderId: idOf('user', memberId),
        capability: 'calendar.events',
        terms: { scope: { from: null, to: null, titles: true } },
        termsKey: crypto.randomUUID(),
        purpose: 'Find a time for lunch',
        requestedBy: null,
        requestExpiresAt: new Date(Date.now() + 86_400_000),
        askedUntil: null,
      },
      new Date(),
    );
    const { page, errors, close } = await open(owner, `/app/requests/${permission.id}`);
    const checked = page.locator('.pp-checked');
    await checked.waitFor();
    expect(await checked.getAttribute('data-asker')).toBe('max@example.com');
    expect(await checked.textContent()).toBe('max@example.com');
    expect(errors).toEqual([]);
    await close();
    await owner.json(`/v1/requests/${permission.id}/deny`, {});
  });
});

describe('changing a permission in the app', { timeout: 30_000 }, () => {
  test('the owner ends it sooner from You share', async () => {
    const id = await granted();
    const before = await grant(owner, id);
    const app = await open(owner, `/app/you-share/permissions/${id}`);
    try {
      await app.page.locator('[data-permission-length]').click();
      await app.page.locator('[data-sooner="In a week"]').check();
      await app.page.getByRole('button', { name: 'Save' }).click();
      await app.page.getByText(/^It now ends /).waitFor();
      const after = await grant(owner, id);
      expect(Date.parse(after.valid_until!)).toBeLessThan(Date.parse(before.valid_until!));
      expect(Date.parse(after.valid_until!) - Date.now()).toBeLessThan(8 * 86_400_000);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('the person using it asks for longer from Shared with you', async () => {
    const id = await granted();
    const app = await open(member, `/app/shared/permissions/${id}`);
    try {
      await app.page.getByRole('button', { name: 'Ask for longer' }).click();
      await app.page.locator('[data-longer]').first().check();
      await app.page.getByRole('button', { name: 'Send request' }).click();
      await app.page.getByText('Asked Ada for longer.').waitFor();
      const asked = (await grant(member, id)).extension_request_id;
      expect(asked).toBeTruthy();
      // The page now says it waits for the owner.
      await app.page.locator(`[data-permission-extension="${asked}"]`).waitFor();
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('your accounts in the app', { timeout: 30_000 }, () => {
  test('one Google sign-in is one row with its services, and Disconnect takes them all (D156)', async () => {
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    await harness.storage.system.connections.save({
      ownerId: idOf('user', memberId),
      connector: 'google',
      subject: 'g-max',
      label: 'max@gmail.com',
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: await vault.seal('ya29.test', `access:${memberId}:google:g-max`),
      refreshToken: null,
      expiresAt: null,
    });
    const listed = async () =>
      ((await (await member.request('/v1/connections')).json()) as { status: string }[]).map(
        (c) => c.status,
      );
    const kinds = (await listed()).length;
    expect(kinds).toBeGreaterThan(1);
    const app = await open(member, '/app/connections');
    try {
      // One row for the sign-in, naming each of its services; Disconnect is on its page.
      const row = app.page.locator('[data-sign-in]');
      await row.first().waitFor({ timeout: 10_000 });
      expect(await row.count()).toBe(1);
      expect((await row.getAttribute('data-sign-in'))!.split(' ').length).toBe(kinds);
      await row.click();
      await app.page.locator('[data-account-page]').waitFor({ timeout: 10_000 });
      await app.page.getByRole('button', { name: 'Disconnect' }).click();
      const dialog = app.page.getByRole('dialog');
      await dialog.getByText('Disconnect max@gmail.com?').waitFor();
      await dialog.getByRole('button', { name: 'Disconnect' }).click();
      await dialog.waitFor({ state: 'hidden' });
      expect((await listed()).every((status) => status !== 'connected')).toBe(true);
      expect(app.errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('the Google setup guide in the app', { timeout: 30_000 }, () => {
  test("its connect button reaches Google's sign-in under the app's CSP", async () => {
    const { page, errors, close } = await open(owner, '/app/admin/google');
    // Google's page, stubbed: reaching it at all is what the CSP used to stop.
    await page.route('https://accounts.google.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Google</p>' }),
    );
    await page.getByRole('button', { name: 'Connect another account' }).click();
    await page.waitForURL('https://accounts.google.com/**', { timeout: 10_000 });
    const url = new URL(page.url());
    expect(url.searchParams.get('client_id')).toBe('test.apps.googleusercontent.com');
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/v1/connections/google/callback`);
    expect(errors).toEqual([]);
    await close();
  });

  test('a change on the admin page reaches Add a connector without reloading', async () => {
    const { page, errors, close } = await open(owner, '/app/admin/services');
    try {
      const gmail = page.getByRole('switch', { name: 'Gmail' });
      await gmail.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
      await expect.poll(() => gmail.isChecked(), { timeout: 10_000 }).toBe(false);
      // Connectors open from Home (D182): Add a connector on its card, or Add in its empty well.
      await page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('link', { name: /^Home/ })
        .click();
      await page.locator('a[href$="/app/connections?add=1"]').first().click();
      const dialog = page.getByRole('dialog', { name: 'Add a connector' });
      await dialog.getByText('Google Calendar').waitFor({ timeout: 10_000 });
      expect(await dialog.getByText('Gmail').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await owner.json('/v1/admin/services/google_gmail/on', {});
      await close();
    }
  });

  test('coming back from Google says it is connected, and no sign-in failed', async () => {
    const back = '/app/admin/google?connected=Connected.%20Now%20check%20the%20connection.';
    const { page, errors, close } = await open(owner, back);
    await page.getByText('Connected. Now check the connection.').waitFor({ timeout: 10_000 });
    expect(await page.getByRole('button', { name: 'Error details' }).count()).toBe(0);
    expect(errors).toEqual([]);
    await close();
  });
});

describe('deleting your account in the app', { timeout: 30_000 }, () => {
  test('takes your username to confirm, then signs you out (D159)', async () => {
    const leaver = new Browser(() => app);
    const link = await linkOf(
      await owner.json('/v1/admin/invites', { email: 'lee@example.com', role: 'member' }),
    );
    await leaver.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Lee',
      password: 'member-password-2',
    });
    expect((await leaver.signIn('lee@example.com', 'member-password-2')).status).toBe(200);
    await leaver.request('/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'lee' }),
    });
    const view = await open(leaver, '/app/account');
    try {
      await view.page.getByRole('button', { name: 'Delete your account' }).click();
      const dialog = view.page.getByRole('dialog');
      const confirm = dialog.getByRole('button', { name: 'Delete account' });
      expect(await confirm.isDisabled()).toBe(true);
      await dialog.getByRole('textbox').fill('lee');
      await confirm.click();
      await view.page.waitForURL(`${BASE}/app/login`);
      expect((await leaver.request('/v1/me')).status).toBe(401);
      expect(view.errors).toEqual([]);
    } finally {
      await view.close();
    }
  });
});

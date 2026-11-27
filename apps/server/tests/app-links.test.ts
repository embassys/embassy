/**
 * A deployment's `links` (D99) cover every page of the app the server sends
 * people to, not only those the MCP server names: none stays at `/app/…`.
 */
import { appLinks, type AppLinks } from '@embassys/core';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

/** Every page the server sends people to, which `appLinks` puts under `/app`. */
const PAGES = [
  'home',
  'activity',
  'account',
  'setup',
  'recover',
  'invite',
  'sharedRequest',
] as const satisfies readonly (keyof AppLinks)[];

/** The same pages under `/elsewhere`, as a deployment serving them itself names them. */
function elsewhere(publicUrl: string): Partial<AppLinks> {
  const at = (path: string) => `${publicUrl}/elsewhere/${path}`;
  return {
    home: () => at('home'),
    activity: () => at('activity'),
    account: () => at('account'),
    setup: () => at('setup'),
    recover: () => at('recover'),
    invite: (token) => at(`invite/${token}`),
    sharedRequest: (id) => at(`asked/${id}`),
  };
}

const unexpected = () => Promise.resolve(new Response('unexpected', { status: 599 }));
let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);
const member = new Browser(() => app);
const located = (response: Response) => response.headers.get('location');

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    links: elsewhere,
    platform: { fetch: unexpected, fetchClientMetadata: unexpected },
  }));
});
afterAll(() => harness.close());

test('the override names every page the server links to', () => {
  const own = elsewhere(BASE);
  const defaults = appLinks(BASE);
  for (const page of PAGES) {
    expect(own[page], page).toBeDefined();
    expect((defaults[page] as (arg: string) => string)('x')).toContain('/app/');
  }
});

test('before setup, the setup page is the deployment’s', async () => {
  for (const path of ['/', '/setup', '/login'])
    expect(located(await app.request(`${BASE}${path}`))).toBe('/elsewhere/setup');
});

test('after setup, every page the server sends people to is the deployment’s', async () => {
  await setUp(admin);
  expect(located(await admin.request('/'))).toBe('/elsewhere/home');
  expect(located(await admin.request('/activity'))).toBe('/elsewhere/activity');
  expect(located(await admin.request('/setup'))).toBe('/elsewhere/setup');
  expect(located(await admin.request('/recover'))).toBe('/elsewhere/recover');
  expect(located(await admin.request('/invite/abc'))).toBe('/elsewhere/invite/abc');

  // The account menu's Change password: the Password section of the account page.
  expect(located(await admin.request('/account/password'))).toBe('/elsewhere/account#password');

  // The invite the admin sends.
  const link = await linkOf(await admin.json('/v1/admin/invites', { email: 'max@example.com' }));
  expect(link).toMatch(new RegExp(`^${BASE}/elsewhere/invite/[A-Za-z0-9_-]{43}$`));
  const accepted = await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect(accepted.status).toBe(200);
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);

  // A request, as the one who asked opens it.
  const id = async (browser: Browser) =>
    idOf('user', ((await (await browser.request('/v1/me')).json()) as { id: string }).id);
  const { permission } = await harness.storage.system.permissions.request(
    {
      ownerId: await id(admin),
      holderId: await id(member),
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
  expect(located(await member.request(`/requests/${permission.id}`))).toBe(
    `/elsewhere/asked/${permission.id}`,
  );
});

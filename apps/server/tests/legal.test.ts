/**
 * The privacy policy and terms every server serves, for its people and for
 * Google's consent screen: the app's pages (`/privacy` and `/terms` open
 * them), rendered on the server for anyone, the admin's contact on them, and
 * the admin's own pages instead.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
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

const server = (fields: Record<string, string>) =>
  admin.json('/v1/admin/server', { serverName: 'Family', publicUrl: BASE, ...fields });

describe('the built-in pages', () => {
  test('are public, name the server and give the first admin as the contact', async () => {
    await server({});
    expect((await visitor.request('/privacy')).headers.get('location')).toBe('/app/privacy');
    expect((await visitor.request('/terms')).headers.get('location')).toBe('/app/terms');
    const privacy = await visitor.request('/app/privacy');
    expect(privacy.status).toBe(200);
    // Rendered on the server, so a reader that runs no script sees it all.
    const html = await privacy.text();
    expect(html).toContain('Privacy at <!-- -->Family');
    expect(html).toContain(`mailto:${ADMIN.email}`);
    expect(html).toContain('Limited Use');
    const terms = await (await visitor.request('/app/terms')).text();
    expect(terms).toContain('Terms of <!-- -->Family');
    expect(terms).toContain(`mailto:${ADMIN.email}`);
    expect(await (await visitor.request('/app/login')).text()).toContain('href="/privacy"');
  });

  test('show the contact the admin sets', async () => {
    expect((await server({ contact: 'Help@Family.example' })).status).toBe(200);
    expect(await (await visitor.request('/app/privacy')).text()).toContain(
      'mailto:help@family.example',
    );
    const data = (await (await admin.request('/v1/admin')).json()) as { contact: string };
    expect(data.contact).toBe('help@family.example');
  });
});

describe('the admin’s own pages', () => {
  test('replace the built-in ones, and the guide links to them', async () => {
    const saved = await server({
      privacyUrl: 'https://family.example/privacy',
      termsUrl: 'https://family.example/terms',
    });
    expect(saved.status).toBe(200);
    const privacy = await visitor.request('/privacy');
    expect(privacy.status).toBe(302);
    expect(privacy.headers.get('location')).toBe('https://family.example/privacy');
    expect((await visitor.request('/terms')).headers.get('location')).toBe(
      'https://family.example/terms',
    );
    // The app's own addresses lead there too.
    expect((await visitor.request('/app/privacy')).headers.get('location')).toBe(
      'https://family.example/privacy',
    );
    const guide = await (await admin.request('/v1/admin/connectors/google')).text();
    expect(guide).toContain('https://family.example/privacy');
  });

  test('emptying them brings the built-in pages back', async () => {
    await server({});
    expect((await visitor.request('/privacy')).headers.get('location')).toBe('/app/privacy');
    expect((await visitor.request('/app/privacy')).status).toBe(200);
  });

  test('must be https addresses, and the contact an email address', async () => {
    expect((await server({ privacyUrl: 'http://family.example/privacy' })).status).toBe(400);
    expect((await server({ termsUrl: 'not a link' })).status).toBe(400);
    expect((await server({ contact: 'nobody' })).status).toBe(400);
  });
});

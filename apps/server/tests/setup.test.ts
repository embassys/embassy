/**
 * After deploy: the setup page, invites, password resets, the admin page and
 * rotating the deploy secret, as a self-hoster and the people they invite
 * would use them.
 */
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv, type EmbassyOptions } from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let ip = 0;

function ports(): Pick<EmbassyOptions, 'storage' | 'platform'> {
  return {
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      // Each test client gets its own address, so rate limits apply per test.
      clientIp: (request) => request.headers.get('x-test-ip') ?? `client-${ip}`,
    },
  };
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({ secret: SECRET, ...ports() }));
});
afterAll(() => harness.close());

const admin = new Browser(() => app);

/** Creates an invite on the admin page and returns its link. */
async function invite(email: string, role = 'member'): Promise<string> {
  const page = await admin.json('/v1/admin/invites', { email, role });
  expect(page.status).toBe(200);
  return linkOf(page);
}

describe('configuration', () => {
  test('refuses a missing, short or example secret', () => {
    expect(() => embassyOptionsFromEnv({})).toThrowError('EMBASSY_SECRET is missing');
    expect(() => embassyOptionsFromEnv({ EMBASSY_SECRET: 'short' })).toThrowError('32 characters');
    expect(() =>
      embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET, EMBASSY_SECRET_PREVIOUS: SECRET }),
    ).toThrowError('EMBASSY_SECRET_PREVIOUS');
  });
});

describe('before setup', () => {
  test("serves the design package's stylesheet, fonts and art, and the setup page uses them", async () => {
    const visitor = new Browser(() => app);
    const page = await visitor.request('/app/setup');
    expect(page.headers.get('content-security-policy')).toContain("font-src 'self'");
    const html = await page.text();
    const stylesheet = /<link rel="stylesheet" href="([^"]+)"/.exec(html)?.[1];
    expect(stylesheet).toMatch(/^\/assets\/app\/app\.[0-9A-F]{8}\.css$/);
    const css = await visitor.request(stylesheet!);
    expect(css.status).toBe(200);
    expect(css.headers.get('cache-control')).toContain('immutable');
    expect(await css.text()).toContain('--lagoon');
    const font = await visitor.request('/assets/landing/fonts/albert-sans-600-latin.woff2');
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expect(new TextDecoder().decode((await font.arrayBuffer()).slice(0, 4))).toBe('wOF2');
    expect((await visitor.request('/assets/app/art/favicon.svg')).status).toBe(200);
    expect((await visitor.request('/assets/nothing.css')).status).toBe(404);
  });

  test('only the setup page answers', async () => {
    const visitor = new Browser(() => app);
    expect((await visitor.request('/')).headers.get('location')).toBe('/app/setup');
    expect((await visitor.request('/setup')).headers.get('location')).toBe('/app/setup');
    const page = await visitor.request('/app/setup');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root"></div>');
    expect(await (await visitor.request('/app/api/sign-in')).json()).toMatchObject({ setup: true });
    // The app's own API answers as the rest does, not with a page to follow.
    for (const path of ['/app/api/setup', '/v1/me']) {
      const api = await visitor.request(path);
      expect(api.status).toBe(503);
      expect(await api.json()).toMatchObject({ reason: 'not_set_up' });
    }
    expect((await visitor.request('/mcp', { method: 'POST' })).status).toBe(503);
    expect((await visitor.request('/.well-known/oauth-protected-resource/mcp')).status).toBe(503);
  });

  test('refuses the wrong secret, another address and a weak password', async () => {
    ip++;
    const visitor = new Browser(() => app);
    const body = { secret: SECRET, publicUrl: BASE, ...ADMIN };
    const wrong = await visitor.json('/setup', { ...body, secret: `${SECRET}x` });
    expect(wrong.status).toBe(403);
    const elsewhere = await visitor.json('/setup', { ...body, publicUrl: 'https://other.example' });
    expect(elsewhere.status).toBe(400);
    expect(await elsewhere.text()).toContain('Open the setup page at https://other.example');
    const weak = await visitor.json('/setup', { ...body, password: 'short' });
    expect(weak.status).toBe(400);
    expect(await harness.storage.system.settings.get('settings')).toBeNull();
  });

  test('refuses a wrong deploy secret every time, without locking setup for its owner', async () => {
    ip++;
    const visitor = new Browser(() => app);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++)
      statuses.push(
        (await visitor.json('/setup', { ...ADMIN, secret: 'x'.repeat(40), publicUrl: BASE }))
          .status,
      );
    // A secret of 32 random characters can't be guessed; a lock would let anyone keep the owner out (D134).
    expect(statuses).toEqual([403, 403, 403, 403, 403, 403]);
  });
});

describe('setup', () => {
  test('the first account becomes the admin, with the server’s name and their username', async () => {
    ip++;
    const weak = await admin.json('/setup', {
      secret: SECRET,
      publicUrl: BASE,
      ...ADMIN,
      serverName: 'Okafor household',
      username: 'No Way',
    });
    expect(weak.status).toBe(400);
    const setup = await admin.json('/setup', {
      secret: SECRET,
      publicUrl: BASE,
      ...ADMIN,
      serverName: 'Okafor household',
      username: 'ada',
    });
    expect(setup.status).toBe(200);
    expect((await admin.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    // No second screen asks for the username.
    expect(await (await admin.request('/v1/me')).json()).toMatchObject({
      email: ADMIN.email,
      handle: 'ada',
      handle_confirmed: true,
    });
    // The admin's Home lists what is left: no email sender here yet.
    expect(await (await admin.request('/app/api/setup')).json()).toMatchObject({
      server_name: 'Okafor household',
      admin: true,
      email_set_up: false,
    });
    expect((await admin.request('/v1/admin')).status).toBe(200);
    expect((await admin.request('/admin')).headers.get('location')).toBe('/app/admin');
  });

  test('happens once', async () => {
    ip++;
    const late = new Browser(() => app);
    expect((await late.request('/setup')).headers.get('location')).toBe('/app/setup');
    expect((await late.request('/app/setup')).headers.get('location')).toBe('/app/login');
    const again = await late.json('/setup', {
      secret: SECRET,
      publicUrl: BASE,
      ...ADMIN,
      email: 'second@example.com',
    });
    expect(again.status).toBe(409);
  });

  test('keeps secrets out of the settings row', async () => {
    const saved = await admin.json('/v1/admin/connectors/google', {
      clientId: 'test.apps.googleusercontent.com',
      clientSecret: 'google-client-secret',
    });
    expect(saved.status).toBe(200);
    const row = (await harness.storage.system.settings.get('settings'))!;
    expect(row).toContain('test.apps.googleusercontent.com');
    expect(row).not.toContain('google-client-secret');
  });

  test('offers no sign-in with Google, even with a Google client saved', async () => {
    const saved = await admin.json('/v1/admin/connectors/google', {
      clientId: 'test.apps.googleusercontent.com',
      clientSecret: 'google-client-secret',
    });
    expect(saved.status).toBe(200);
    const info = await (await new Browser(() => app).request('/app/api/sign-in')).json();
    expect(info).not.toHaveProperty('google');
    expect(info).toHaveProperty('recover', true);
    const social = await app.request(`${BASE}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ provider: 'google', callbackURL: '/app/home' }),
    });
    expect(social.status).not.toBe(200);
  });
});

describe('invites', () => {
  test('an invited person sets a password and signs in as a member', async () => {
    ip++;
    const link = await invite('member@example.com');
    expect(link).toMatch(new RegExp(`^${BASE}/app/invite/[A-Za-z0-9_-]{43}$`));
    const member = new Browser(() => app);
    const page = await member.request(link);
    expect(page.status).toBe(200);
    const token = link.split('/').at(-1)!;
    expect(await (await member.request(`/app/api/invites/${token}`)).json()).toMatchObject({
      email: 'member@example.com',
    });
    const weak = await member.json('/v1/invites/accept', { token, name: 'Max', password: 'x' });
    expect(weak.status).toBe(400);
    const accepted = await member.json('/v1/invites/accept', {
      token,
      name: 'Max',
      password: 'member-password-1',
    });
    expect(await accepted.json()).toEqual({ email: 'member@example.com' });
    expect((await member.signIn('member@example.com', 'member-password-1')).status).toBe(200);
    expect((await member.request('/v1/admin')).status).toBe(403);
    const reused = await member.json('/v1/invites/accept', {
      token,
      name: 'Max',
      password: 'member-password-1',
    });
    expect(reused.status).toBe(410);
  });

  test('a new link replaces the old one; a cancelled invite stops working', async () => {
    const first = await invite('late@example.com');
    const second = await invite('late@example.com', 'admin');
    expect((await new Browser(() => app).request(first)).status).toBe(404);
    expect((await new Browser(() => app).request(second)).status).toBe(200);
    const [pending] = (await harness.storage.system.invites.list(new Date())).filter(
      (entry) => entry.email === 'late@example.com',
    );
    expect(pending?.role).toBe('admin');
    await admin.json(`/v1/admin/invites/${pending!.id}/delete`, {});
    expect((await new Browser(() => app).request(second)).status).toBe(404);
  });

  test('is refused for an address that has an account', async () => {
    const page = await admin.json('/v1/admin/invites', { email: ADMIN.email, role: 'member' });
    expect(page.status).toBe(409);
  });

  test('only the link’s hash is stored', async () => {
    const link = await invite('hash@example.com');
    const token = link.split('/').at(-1)!;
    const rows = await harness.storage.system.invites.list(new Date());
    expect(rows.some((row) => row.tokenHash === token)).toBe(false);
  });
});

describe('people', () => {
  async function person(email: string) {
    const people = await harness.db.query.user.findMany();
    return people.find((user) => user.email === email)!;
  }

  test('an admin hands out a reset link; it works once and signs out other sessions', async () => {
    ip++;
    const max = await person('member@example.com');
    const page = await admin.json(`/v1/admin/people/${max.id}/reset-link`, {});
    const link = await linkOf(page);
    const member = new Browser(() => app);
    const landing = await member.request(link);
    const target = new URL(landing.headers.get('location')!, BASE);
    expect(target.pathname).toBe('/app/reset-password');
    const token = target.searchParams.get('token')!;
    expect((await member.request(`/app/reset-password?token=${token}`)).status).toBe(200);
    const reset = await member.json('/api/auth/reset-password', {
      token,
      newPassword: 'member-password-2',
    });
    expect(reset.status).toBe(200);
    expect((await member.signIn('member@example.com', 'member-password-1')).status).toBe(401);
    expect((await member.signIn('member@example.com', 'member-password-2')).status).toBe(200);
    const again = await member.json('/api/auth/reset-password', {
      token,
      newPassword: 'member-password-3',
    });
    expect(again.status).toBe(400);
  });

  test('roles change, but never your own', async () => {
    const max = await person('member@example.com');
    await admin.json(`/v1/admin/people/${max.id}/role`, { role: 'admin' });
    expect((await person('member@example.com')).role).toBe('admin');
    await admin.json(`/v1/admin/people/${max.id}/role`, { role: 'member' });
    expect((await person('member@example.com')).role).toBe('member');
    const me = await person(ADMIN.email);
    expect((await admin.json(`/v1/admin/people/${me.id}/role`, { role: 'member' })).status).toBe(
      400,
    );
    expect((await admin.json(`/v1/admin/people/${me.id}/delete`, {})).status).toBe(400);
  });

  test('a removed person can no longer sign in', async () => {
    ip++;
    const link = await invite('leaving@example.com');
    const leaving = new Browser(() => app);
    await leaving.json('/v1/invites/accept', {
      token: link.split('/').at(-1)!,
      name: 'Lee',
      password: 'leaving-password',
    });
    await leaving.signIn('leaving@example.com', 'leaving-password');
    const lee = await person('leaving@example.com');
    expect((await admin.json(`/v1/admin/people/${lee.id}/delete`, {})).status).toBe(200);
    const gone = await leaving.request('/v1/me');
    expect(gone.status).toBe(401);
    expect(await gone.json()).toMatchObject({ error: 'unauthenticated', reason: 'no_credentials' });
    expect((await leaving.signIn('leaving@example.com', 'leaving-password')).status).toBe(401);
  });

  test('members cannot use the admin forms', async () => {
    ip++;
    const member = new Browser(() => app);
    await member.signIn('member@example.com', 'member-password-2');
    expect((await member.form('/v1/admin/invites', { email: 'x@example.com' })).status).toBe(403);
    expect((await member.json('/v1/admin/connectors/google/delete', {})).status).toBe(403);
  });

  test('admin forms refuse other sites', async () => {
    const response = await admin.request('/v1/admin/connectors/google/delete', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
    });
    expect(response.status).toBe(403);
  });
});

describe('recovering an admin', () => {
  test('the deploy secret gives an admin a reset link', async () => {
    ip++;
    const visitor = new Browser(() => app);
    expect((await visitor.json('/recover', { secret: 'nope', email: ADMIN.email })).status).toBe(
      403,
    );
    expect(
      (await visitor.json('/recover', { secret: SECRET, email: 'member@example.com' })).status,
    ).toBe(404);
    const found = await visitor.json('/recover', { secret: SECRET, email: ADMIN.email });
    expect(found.status).toBe(200);
    expect(((await found.json()) as { url: string }).url).toContain('/api/auth/reset-password/');
  });
});

describe('settings', () => {
  test('a change on one instance reaches the others', async () => {
    const other = (await createEmbassy({ secret: SECRET, ...ports() })).app;
    const saved = await admin.json('/v1/admin/server', { serverName: 'Family', publicUrl: BASE });
    expect(await saved.json()).toEqual({ notice: 'Server settings saved.' });
    const elsewhere = new Browser(() => other);
    await elsewhere.signIn(ADMIN.email, ADMIN.password);
    expect(await (await elsewhere.request('/v1/admin')).json()).toMatchObject({
      serverName: 'Family',
    });
  });

  test('checks what the admin enters', async () => {
    expect((await admin.json('/v1/admin/connectors/google', { clientId: 'nope' })).status).toBe(
      400,
    );
    expect((await admin.json('/v1/admin/mail', { apiKey: 're_x', from: '' })).status).toBe(400);
    expect((await admin.json('/v1/admin/federation', { name: 'Not A Name' })).status).toBe(400);
    expect((await admin.json('/v1/admin/federation', { name: 'embassys' })).status).toBe(400);
    expect(
      (await admin.json('/v1/admin/server', { serverName: 'x', publicUrl: 'http://x.example' }))
        .status,
    ).toBe(400);
  });

  test('custom connectors are off until the admin chooses approved only or on (D208)', async () => {
    const mode = async () =>
      ((await (await admin.request('/v1/admin')).json()) as { customConnectors: string })
        .customConnectors;
    expect(await mode()).toBe('off');
    for (const refused of ['', 'yes', 'ON'])
      expect((await admin.json('/v1/admin/custom-connectors', { mode: refused })).status).toBe(400);
    const saved = await admin.json('/v1/admin/custom-connectors', { mode: 'approved' });
    expect(await saved.json()).toEqual({
      notice: 'Only approved custom connectors can be used. Nobody can sign up to build one.',
    });
    expect(await mode()).toBe('approved');
    await admin.json('/v1/admin/custom-connectors', { mode: 'on' });
    expect(await mode()).toBe('on');
    await admin.json('/v1/admin/custom-connectors', { mode: 'off' });
    expect(await mode()).toBe('off');
  });

  test('how long a held write waits: 24 hours, else 10 minutes to 7 days', async () => {
    const minutes = async () =>
      ((await (await admin.request('/v1/admin')).json()) as { writeReviewMinutes: number })
        .writeReviewMinutes;
    expect(await minutes()).toBe(24 * 60);
    for (const refused of ['9', String(7 * 24 * 60 + 1), '1.5', ''])
      expect((await admin.json('/v1/admin/write-review', { minutes: refused })).status).toBe(400);
    const saved = await admin.json('/v1/admin/write-review', { minutes: '60' });
    expect(await saved.json()).toEqual({
      notice: 'Held writes now wait that long for a confirmation.',
    });
    expect(await minutes()).toBe(60);
    await admin.json('/v1/admin/write-review', { minutes: String(24 * 60) });
    expect(await minutes()).toBe(24 * 60);
  });

  test('email through the admin’s Resend account, and leaving it again', async () => {
    const saved = await admin.json('/v1/admin/mail', {
      apiKey: 're_test_key',
      from: 'Family <auth@family.example>',
    });
    expect(saved.status).toBe(200);
    expect(await harness.storage.system.settings.get('settings')).not.toContain('re_test_key');
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({
      mailVia: 'resend',
      mailFrom: 'Family <auth@family.example>',
    });
    // An empty key keeps the saved one.
    const renamed = await admin.json('/v1/admin/mail', {
      apiKey: '',
      from: 'Family <hello@family.example>',
    });
    expect(renamed.status).toBe(200);
    await admin.json('/v1/admin/mail/delete', {});
    expect(await (await admin.request('/v1/admin')).json()).toMatchObject({ mailVia: null });
  });

  test('joining the federation makes a signing key, kept when central can’t be reached', async () => {
    const saved = await admin.json('/v1/admin/federation', {
      name: 'family',
      apiKey: 'emb_live_test',
    });
    expect(saved.status).toBe(409);
    expect(await saved.json()).toMatchObject({
      message: 'Embassys could not be reached. Try again in a moment.',
    });
    expect(await harness.storage.system.settings.get('settings')).not.toContain('emb_live_test');
    const handshake = await new Browser(() => app).request('/.well-known/embassys-tenant');
    expect(handshake.status).toBe(200);
    expect(await handshake.json()).toMatchObject({ name: 'family' });
    await admin.json('/v1/admin/federation/delete', {});
    const left = await new Browser(() => app).request('/.well-known/embassys-tenant');
    expect(left.status).toBe(200);
    expect(await left.json()).toMatchObject({ name: '', keys: [], accepts_external: false });
  });

  test('a server outside any federation still serves its handshake, with no name or keys', async () => {
    const handshake = await new Browser(() => app).request('/.well-known/embassys-tenant');
    expect(handshake.status).toBe(200);
    const body = await handshake.json();
    expect(body).toMatchObject({
      protocol: 'embassys-tenant/1',
      name: '',
      keys: [],
      accepts_external: false,
      auth: { mobile_start: expect.stringMatching(/\/auth\/mobile\/start$/) },
    });
    expect(body.public_url).toMatch(/^https?:\/\//);
    expect(body.display_name).toBeTruthy();
  });
});

describe('sign-in limits', () => {
  const signIn = (email: string, password: string) =>
    new Browser(() => app).request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });

  test('ten wrong passwords pause that account, and only that one', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++)
      statuses.push((await signIn('member@example.com', 'wrong-password')).status);
    // The old password tried after the change above was the first of the ten.
    expect(statuses).toEqual([...Array(9).fill(401), 429, 429]);
    // Paused, even with the right password, for up to 15 minutes (D134).
    expect((await signIn('member@example.com', 'member-password-2')).status).toBe(429);
    // Everyone else signs in as before, from wherever.
    expect((await signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
  });

  test('five wrong current passwords pause changing it', async () => {
    const browser = new Browser(() => app);
    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++)
      statuses.push(
        (
          await browser.json('/api/auth/change-password', {
            currentPassword: 'not-the-password',
            newPassword: 'another-password-123',
          })
        ).status,
      );
    expect(statuses.slice(0, 5).every((status) => status >= 400 && status < 429)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  test('an address nobody has is never paused, and nothing is counted for it', async () => {
    const counted = (await harness.db.select().from(schema.rateLimits)).length;
    for (let i = 0; i < 12; i++)
      expect((await signIn('nobody@example.com', 'wrong-password')).status).toBe(401);
    expect(await harness.db.select().from(schema.rateLimits)).toHaveLength(counted);
  });
});

describe('rotating the deploy secret', () => {
  const NEW_SECRET = 'rotated-deploy-secret-9876543210-zyxwvutsrqpo';

  test('the old secret as previous keeps everything working, then can go', async () => {
    const rotated = (
      await createEmbassy({
        ...embassyOptionsFromEnv({ EMBASSY_SECRET: NEW_SECRET, EMBASSY_SECRET_PREVIOUS: SECRET }),
        ...ports(),
      })
    ).app;
    const session = new Browser(() => rotated);
    await session.signIn(ADMIN.email, ADMIN.password);
    expect(await (await session.request('/v1/admin')).json()).toMatchObject({
      rotation: 'rotated',
    });

    const after = (await createEmbassy({ secret: NEW_SECRET, ...ports() })).app;
    const later = new Browser(() => after);
    await later.signIn(ADMIN.email, ADMIN.password);
    expect(await (await later.request('/v1/admin')).json()).toMatchObject({ rotation: 'none' });
    await expect(createEmbassy({ secret: SECRET, ...ports() })).rejects.toThrow(
      'EMBASSY_SECRET_PREVIOUS',
    );
    expect((await later.json('/recover', { secret: SECRET, email: ADMIN.email })).status).toBe(403);
  });
});

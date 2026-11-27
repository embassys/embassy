/**
 * A person's own account through the client API's `/v1/me`: choosing a username once,
 * changing their name, picture, language and time zone, and deleting the
 * account, with the username held afterwards so nobody can pose as them.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, Browser, linkOf, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let ip = 0;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      clientIp: () => `client-${ip}`,
    },
  }));
  await setUp(admin);
});
afterAll(() => harness.close());

const admin = new Browser(() => app);

/** Invites `email`, accepts as them and returns their signed-in browser. */
async function join(email: string, password = 'member-password-1'): Promise<Browser> {
  ip++;
  const page = await admin.json('/v1/admin/invites', { email, role: 'member' });
  const link = await linkOf(page);
  const browser = new Browser(() => app);
  const accepted = await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: email.split('@')[0],
    password,
  });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await browser.signIn(email, password)).status).toBe(200);
  return browser;
}

function patch(browser: Browser, body: unknown): Promise<Response> {
  return browser.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function me(browser: Browser): Promise<Record<string, unknown>> {
  return (await (await browser.request('/v1/me')).json()) as Record<string, unknown>;
}

describe('username', () => {
  test('starts unconfirmed, is chosen once, and is then locked', async () => {
    const sam = await join('sam.jones@example.com');
    expect(await me(sam)).toMatchObject({ handle: 'sam_jones', handle_confirmed: false });

    const chosen = await patch(sam, { handle: 'samj' });
    expect(chosen.status).toBe(200);
    expect(await chosen.json()).toMatchObject({ handle: 'samj', handle_confirmed: true });

    // Sending the same name again changes nothing; another is refused.
    expect((await patch(sam, { handle: 'samj' })).status).toBe(200);
    const locked = await patch(sam, { handle: 'samuel' });
    expect(locked.status).toBe(409);
    expect(await locked.json()).toMatchObject({ error: 'conflict', reason: 'username_locked' });
  });

  test('keeps the name it was given by confirming it', async () => {
    const kim = await join('kim@example.com');
    const kept = await patch(kim, { handle: 'kim' });
    expect(await kept.json()).toMatchObject({ handle: 'kim', handle_confirmed: true });
  });

  test("refuses someone else's name, system names and generated-looking names", async () => {
    const lou = await join('lou@example.com');
    for (const handle of ['admin', 'support', 'user_1234', 'kim']) {
      const refused = await patch(lou, { handle });
      expect(refused.status, handle).toBe(409);
      expect(await refused.json()).toMatchObject({ reason: 'username_unavailable' });
    }
    expect(await me(lou)).toMatchObject({ handle: 'lou', handle_confirmed: false });
  });

  test('a null username asks for one', async () => {
    const response = await patch(admin, { handle: null });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'username_required' });
  });
});

describe('profile', () => {
  test('changes the name, picture, language, time zone and public profile', async () => {
    const changed = await patch(admin, {
      display_name: 'Ada L',
      avatar_url: 'https://example.com/ada.png',
      locale: 'fr-FR',
      timezone: 'Europe/Paris',
      public_profile: true,
      require_own_agent_approval: true,
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      display_name: 'Ada L',
      avatar_url: 'https://example.com/ada.png',
      locale: 'fr-FR',
      timezone: 'Europe/Paris',
      public_profile: true,
      require_own_agent_approval: true,
    });
    expect(await me(admin)).toMatchObject({ require_own_agent_approval: true });

    // Null removes the picture and leaves everything else.
    const cleared = await patch(admin, {
      avatar_url: null,
      display_name: null,
      locale: null,
      require_own_agent_approval: null,
    });
    expect(await cleared.json()).toMatchObject({
      display_name: 'Ada L',
      avatar_url: null,
      locale: 'fr-FR',
      require_own_agent_approval: true,
    });
    expect(await (await patch(admin, { require_own_agent_approval: false })).json()).toMatchObject({
      require_own_agent_approval: false,
    });
    await patch(admin, { display_name: ADMIN.name });
  });

  test('refuses unknown fields and values that are not what they claim', async () => {
    for (const body of [
      { role: 'admin' },
      { timezone: 'Mars/Olympus' },
      { avatar_url: 'javascript:alert(1)' },
      { handle: 'No Spaces' },
      { display_name: '' },
      'not an object',
    ]) {
      const response = await patch(admin, body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(await response.json()).toMatchObject({
        error: 'unprocessable',
        reason: 'schema_validation_failed',
      });
    }
  });

  test('needs someone signed in', async () => {
    const response = await patch(new Browser(() => app), { display_name: 'Nobody' });
    expect(response.status).toBe(401);
  });
});

describe('deleting the account', () => {
  test('the only admin cannot delete theirs', async () => {
    const response = await admin.request('/v1/me', { method: 'DELETE' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'last_admin' });
    expect((await admin.request('/v1/me')).status).toBe(200);
  });

  test('deletes it at once and holds the username', async () => {
    const pat = await join('pat@example.com', 'pat-password-123');
    await patch(pat, { handle: 'patricia' });
    const deleted = await pat.request('/v1/me', { method: 'DELETE' });
    expect(deleted.status).toBe(202);
    expect(await deleted.json()).toEqual({
      status: 'pending_deletion',
      message: 'your account is being deleted',
    });
    expect((await pat.request('/v1/me')).status).toBe(401);
    expect((await pat.signIn('pat@example.com', 'pat-password-123')).status).toBe(401);

    const other = await join('patricia@example.com');
    expect(await me(other)).toMatchObject({ handle: 'patricia2' });
    const taken = await patch(other, { handle: 'patricia' });
    expect(await taken.json()).toMatchObject({ reason: 'username_unavailable' });
  });

  test('a person the admin removes has their username held too', async () => {
    await join('robin@example.com');
    const people = await harness.db.query.user.findMany();
    const robin = people.find((user) => user.email === 'robin@example.com')!;
    expect((await admin.json(`/v1/admin/people/${robin.id}/delete`, {})).status).toBe(200);
    const next = await join('robin@example.org');
    expect(await me(next)).toMatchObject({ handle: 'robin2' });
  });
});

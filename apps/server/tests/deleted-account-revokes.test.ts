/**
 * Deleting an account revokes its accounts at the provider: Google's grant
 * does not outlive the person, whether they delete their own account or an
 * admin deletes it.
 */
import type { ConnectorFetch } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { Browser, linkOf, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);
const SCOPES = [
  'calendar.events.readonly',
  'calendar.events.owned',
  'gmail.readonly',
  'gmail.send',
  'documents',
  'drive.readonly',
  'drive.file',
];
/** The tokens Google was asked to revoke. */
const revoked: string[] = [];
/** Each connect signs in to a Google account of its own. */
let accounts = 0;

/** Google itself, as the middleware standing in for it answers. */
const google: ConnectorFetch = async (request, next) => {
  const url = request.url.split('?')[0]!;
  if (url === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: 'access_1',
      refresh_token: 'refresh_1',
      expires_in: 3600,
      // Everything the connector asks for, so every kind of data connects.
      scope: [
        'openid',
        'email',
        'profile',
        ...SCOPES.map((scope) => `https://www.googleapis.com/auth/${scope}`),
      ].join(' '),
    });
  if (url === 'https://oauth2.googleapis.com/revoke') {
    revoked.push(new URLSearchParams(await request.text()).get('token') ?? '');
    return new Response(null, { status: 200 });
  }
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
    return Response.json({ sub: `g-${++accounts}`, email: `person${accounts}@gmail.com` });
  return next(request);
};

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      connectorFetch: google,
    },
  }));
  await setUp(admin);
  const saved = await admin.json('/v1/admin/connectors/google', {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(saved.status).toBe(200);
});
afterAll(() => harness.close());

/** A new member of the server, signed in, with a Google account connected. */
async function memberWithGoogle(email: string): Promise<Browser> {
  const browser = new Browser(() => app);
  const link = await linkOf(await admin.json('/v1/admin/invites', { email, role: 'member' }));
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Pat',
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  const start = await browser.json('/v1/connections/google/start', {});
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  const state = new URL(url).searchParams.get('state')!;
  await browser.request(`/v1/connections/google/callback?state=${state}&code=c`);
  const list = (await (await browser.request('/v1/connections')).json()) as unknown[];
  expect(list.length).toBeGreaterThan(0);
  return browser;
}

test('deleting one’s own account revokes its Google account', async () => {
  const pat = await memberWithGoogle('pat@example.com');
  revoked.length = 0;
  expect((await pat.request('/v1/me', { method: 'DELETE' })).status).toBe(202);
  expect(revoked).toEqual(['refresh_1']);
});

test('an admin deleting the account revokes it too', async () => {
  const robin = await memberWithGoogle('robin@example.com');
  const id = ((await (await robin.request('/v1/me')).json()) as { id: string }).id;
  revoked.length = 0;
  expect((await admin.json(`/v1/admin/people/${id}/delete`, {})).status).toBe(200);
  expect(revoked).toEqual(['refresh_1']);
});

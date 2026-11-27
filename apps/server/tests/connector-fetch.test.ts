/**
 * A deployment's middleware around connectors' provider calls (D68): every
 * call the Google connector makes, from connecting to a capability run and
 * revoking, reaches it with the connector's ID, and it can answer in the
 * provider's place. The platform's fetch never sees those calls.
 */
import type { ConnectorFetch } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);
/** What the platform's fetch was asked for, and what the middleware saw. */
const platform: string[] = [];
const wrapped: { connector: string; url: string }[] = [];

/** Answers for Google itself, as a deployment's middleware standing in for it would. */
const middleware: ConnectorFetch = async (request, next, connector) => {
  const url = request.url.split('?')[0]!;
  wrapped.push({ connector, url });
  if (url === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: 'acct_1',
      refresh_token: 'acct_1',
      expires_in: 31_536_000,
      scope: 'openid email https://www.googleapis.com/auth/calendar.readonly',
    });
  if (url === 'https://oauth2.googleapis.com/revoke') return new Response(null, { status: 200 });
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
    expect(request.headers.get('authorization')).toBe('Bearer acct_1');
    return Response.json({ sub: 'g-ada', email: 'ada@gmail.com' });
  }
  if (new URL(url).hostname === 'www.googleapis.com') return Response.json({ items: [] });
  return next(request);
};

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async (input, init) => {
        platform.push(new Request(input, init).url);
        return new Response('unexpected', { status: 599 });
      },
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      connectorFetch: middleware,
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

test('connecting, a capability run and revoking go through the middleware', async () => {
  const start = await admin.json('/v1/connections/google/start', { return: 'setup' });
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  // Without its own consent page, the browser goes to Google's.
  expect(url.startsWith('https://accounts.google.com/')).toBe(true);
  const state = new URL(url).searchParams.get('state')!;
  const back = await admin.request(`/v1/connections/google/callback?state=${state}&code=c`);
  expect(back.headers.get('location')).toContain('/app/admin/google?connected=');

  const checked = await admin.json('/v1/admin/connectors/google/check', {});
  expect(await checked.json()).toMatchObject({ notice: expect.stringContaining('Google works.') });

  const list = (await (await admin.request('/v1/connections')).json()) as { id: string }[];
  // Removing the account's last kind of data revokes it at the provider.
  for (const { id } of list)
    expect((await admin.request(`/v1/connections/${id}`, { method: 'DELETE' })).ok).toBe(true);

  expect(wrapped.every((call) => call.connector === 'google')).toBe(true);
  expect(wrapped.map((call) => call.url)).toEqual(
    expect.arrayContaining([
      'https://oauth2.googleapis.com/token',
      'https://openidconnect.googleapis.com/v1/userinfo',
      'https://oauth2.googleapis.com/revoke',
    ]),
  );
  expect(wrapped.some((call) => call.url.startsWith('https://www.googleapis.com/'))).toBe(true);
  expect(platform.filter((one) => one.includes('googleapis.com'))).toEqual([]);
});

/**
 * How assistants become clients (D132): registration is off until an admin
 * turns it on, a metadata document is stored only once a person signs in,
 * and the admin can let in trusted assistants only.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { ADMIN, BASE, Browser, SECRET, setUp } from './helpers.ts';

const ISSUER = `${BASE}/api/auth`;
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let fetched = 0;

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href !== CLIENT) return new Response('unexpected', { status: 599 });
  fetched++;
  return Response.json({
    client_id: CLIENT,
    client_name: 'Example Agent',
    redirect_uris: [CALLBACK],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
}

const admin = new Browser(() => app);

const metadata = async () =>
  (await (await app.request(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json()) as {
    registration_endpoint?: string;
  };

const register = () =>
  app.request(`${ISSUER}/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Some Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });

/** Starts the assistant's sign-in from `browser`; the answer's redirect, if any. */
async function authorize(browser: Browser): Promise<Response> {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(randomToken(48)),
    code_challenge_method: 'S256',
    resource: `${BASE}/mcp`,
  });
  return browser.request(`/api/auth/oauth2/authorize?${params}`);
}

const stored = async () =>
  (await harness.db.select().from(schema.oauthClient)).filter((row) => row.clientId === CLIENT);

const assistants = async () =>
  (
    (await (await admin.request('/v1/admin')).json()) as {
      signIn: { assistants: { registration: boolean; trusted: string[]; trustedOnly: boolean } };
    }
  ).signIn.assistants;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: outbound },
  }));
  await setUp(admin);
});
afterAll(() => harness.close());

describe('assistants that register themselves', () => {
  test('are refused until the admin turns registration on', async () => {
    expect(await assistants()).toEqual({
      registration: false,
      trusted: ['claude.ai', 'chatgpt.com'],
      trustedOnly: false,
    });
    expect((await metadata()).registration_endpoint).toBeUndefined();
    expect((await register()).status).toBe(403);

    expect((await admin.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
    expect((await metadata()).registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
    expect((await register()).status).toBeLessThan(300);

    expect((await admin.json('/v1/admin/assistants/registration/off', {})).status).toBe(200);
    expect((await register()).status).toBe(403);
  });
});

describe('an assistant named by its metadata document', () => {
  test('is stored only once a person signs in', async () => {
    const browser = new Browser(() => app);
    const login = new URL((await authorize(browser)).headers.get('location')!, BASE);
    expect(login.pathname).toBe('/app/login');
    expect(fetched).toBe(1);
    expect(await stored()).toHaveLength(0);

    // Another try by someone nobody signed in as stores nothing either.
    expect((await authorize(new Browser(() => app))).headers.get('location')).toContain(
      '/app/login',
    );
    expect(await stored()).toHaveLength(0);

    expect((await browser.signIn(ADMIN.email, ADMIN.password)).status).toBe(200);
    const resumed = await browser.json('/api/auth/oauth2/continue', {
      selected: true,
      oauth_query: login.search.slice(1),
    });
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    const next = (await resumed.json()) as { url?: string; redirect_uri?: string };
    expect(new URL((next.url ?? next.redirect_uri)!, BASE).pathname).toBe('/app/consent');
    expect(await stored()).toMatchObject([{ clientId: CLIENT, name: 'Example Agent' }]);
  });

  test('is refused before anything is fetched when only trusted assistants may sign in', async () => {
    await harness.db.delete(schema.oauthClient);
    expect((await admin.json('/v1/admin/assistants/trusted-only/on', {})).status).toBe(200);
    const before = fetched;
    const refused = await authorize(new Browser(() => app));
    expect(refused.headers.get('location') ?? '').not.toContain('/app/login');
    expect(fetched).toBe(before);

    // Listing its host lets it in.
    const saved = await admin.json('/v1/admin/assistants/trusted', {
      hosts: 'claude.ai, https://client.example',
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect((await assistants()).trusted).toEqual(['claude.ai', 'client.example']);
    expect((await authorize(new Browser(() => app))).headers.get('location')).toContain(
      '/app/login',
    );
  });

  test('the trusted list cannot be emptied while only trusted ones may sign in', async () => {
    expect((await admin.json('/v1/admin/assistants/trusted', { hosts: '' })).status).toBe(400);
    expect((await admin.json('/v1/admin/assistants/trusted', { hosts: 'not a host' })).status).toBe(
      400,
    );
    expect((await admin.json('/v1/admin/assistants/trusted-only/off', {})).status).toBe(200);
    expect((await admin.json('/v1/admin/assistants/trusted', { hosts: '' })).status).toBe(200);
    expect((await admin.json('/v1/admin/assistants/trusted-only/on', {})).status).toBe(400);
  });
});

/**
 * Google CASA AL1 access control test cases (3.1.1 to 3.2.2), through the
 * whole server on PGlite: guards on the trusted layer, attributes nobody sets
 * for themselves, failing closed, other people's objects, cross-site posts,
 * no directory listings, the OAuth flows both ways and their redirect URIs and
 * state. See docs/casa.md.
 *
 * The people: Ada, the admin from setup; Max, a member whose assistant asks
 * Ada for her calendar; Kim, another member, who tries everyone's objects.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring } from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { idOf } from '@embassys/storage';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { appPath } from '../../src/app-paths.ts';
import { createEmbassy, type Embassy } from '../../src/index.ts';
import {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  SECRET,
  setUp,
  toolCall,
} from '../helpers.ts';

const ISSUER = `${BASE}/api/auth`;
const MCP = `${BASE}/mcp`;
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const EVIL = 'https://evil.example';
const INTERNAL = {
  error: 'internal_error',
  reason: 'internal_error',
  message: 'something went wrong handling this request',
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const emails: { to: string[]; text: string }[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.hostname === 'www.googleapis.com')
    return Response.json({
      items: [
        {
          id: 'e1',
          summary: 'Dentist',
          start: { dateTime: '2026-10-20T09:00:00Z' },
          end: { dateTime: '2026-10-20T10:00:00Z' },
        },
      ],
    });
  return new Response('unexpected', { status: 599 });
}

const ada = new Browser(() => app);
const max = new Browser(() => app);
const kim = new Browser(() => app);

/** Invites `email` as a member and signs them in on `browser`. */
async function member(browser: Browser, name: string, email: string, password: string) {
  const link = await linkOf(await ada.json('/v1/admin/invites', { email, role: 'member' }));
  const accepted = await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name,
    password,
  });
  expect(accepted.status).toBe(200);
  expect((await browser.signIn(email, password)).status).toBe(200);
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, quickRetries: false },
    hooks: {
      // A deployment's route that fails with a detail nobody should see.
      routes: (outer) =>
        outer.get('/broken', () => {
          throw new Error('database password is hunter2 for ada@example.com');
        }),
    },
  });
  app = embassy.app;
  await setUp(ada);
  expect(
    (
      await ada.json('/v1/admin/connectors/google', {
        clientId: 'test.apps.googleusercontent.com',
        clientSecret: 'google-secret',
      })
    ).status,
  ).toBe(200);
  expect(
    (await ada.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <auth@example.com>' }))
      .status,
  ).toBe(200);
  await member(max, 'Max', 'max@example.com', 'max-password-1');
  await member(kim, 'Kim', 'kim@example.com', 'kim-password-1');
});
afterAll(() => harness.close());

describe('CASA 3.1.1 least privilege on the trusted layer', () => {
  test('requireUser: the client API answers 401 to nobody signed in', async () => {
    const nobody = new Browser(() => app);
    for (const path of ['/v1/me', '/v1/connections', '/v1/grants', '/v1/credentials']) {
      const refused = await nobody.request(path);
      expect(refused.status, `CASA 3.1.1: GET ${path} signed out`).toBe(401);
    }
  });

  test('requireAdmin: a member is refused the admin API with 403', async () => {
    for (const path of ['/v1/admin', '/v1/admin/sign-in', '/v1/admin/notices']) {
      const refused = await kim.request(path);
      expect(refused.status, `CASA 3.1.1: a member's GET ${path}`).toBe(403);
      expect(await refused.json()).toMatchObject({ reason: 'admins_only' });
    }
    const invite = await kim.json('/v1/admin/invites', {
      email: 'friend@example.com',
      role: 'admin',
    });
    expect(invite.status, "CASA 3.1.1: a member's invite").toBe(403);
    expect((await ada.request('/v1/admin')).status, "CASA 3.1.1: the admin's GET /v1/admin").toBe(
      200,
    );
  });
});

describe('CASA 3.1.2 attributes users cannot set', () => {
  test('signing up with role admin and other server-only fields sets none of them', async () => {
    expect((await ada.json('/v1/admin/email-codes/on', {})).status).toBe(200);
    expect((await ada.json('/v1/admin/email-sign-up/open', {})).status).toBe(200);
    const rowOf = async (email: string) =>
      (await harness.db.select().from(schema.user)).find((user) => user.email === email);
    // Each server-only field (`input: false`), with the value someone would want and its default.
    const fields: [string, unknown, unknown][] = [
      ['role', 'admin', 'member'],
      ['username', 'root', 'mallory-username'],
      ['usernameConfirmed', true, false],
      ['guest', true, false],
      ['approval', 'approved', null],
      ['requireOwnAgentApproval', true, false],
      ['emailVerified', true, false],
    ];
    for (const [field, wanted, left] of fields) {
      const email = `mallory-${field.toLowerCase()}@example.com`;
      const answer = await new Browser(() => app).json('/api/auth/sign-up/email', {
        email,
        password: 'mallory-password-1',
        name: 'Mallory',
        [field]: wanted,
      });
      const row = (await rowOf(email)) as Record<string, unknown> | undefined;
      // Refused outright, or the account is made without it: never as asked.
      if (answer.status === 200) {
        const kept = field === 'username' ? `mallory-${field.toLowerCase()}` : left;
        expect(row?.[field], `CASA 3.1.2: ${field} at sign-up`).toBe(kept);
      } else {
        expect(answer.status, `CASA 3.1.2: ${field} at sign-up`).toBe(400);
        expect(row, `CASA 3.1.2: ${field} at sign-up makes no account`).toBeUndefined();
      }
    }
  });

  test('a member updating themselves cannot make themselves an admin', async () => {
    await kim.json('/api/auth/update-user', { role: 'admin', usernameConfirmed: true });
    expect(await harness.storage.accounts.byEmail('kim@example.com')).toMatchObject({
      role: 'member',
    });
    expect((await kim.request('/v1/admin')).status, 'CASA 3.1.2: still refused').toBe(403);
  });
});

describe('CASA 3.1.3 fail securely', () => {
  test('no principal: 401 on the API and the app’s own reads, nothing served', async () => {
    const nobody = new Browser(() => app);
    for (const path of ['/v1/me', '/v1/admin', '/app/api/setup']) {
      const refused = await nobody.request(path);
      expect(refused.status, `CASA 3.1.3: GET ${path} with no principal`).toBe(401);
    }
    const mcp = await app.request(MCP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(mcp.status, 'CASA 3.1.3: /mcp with no token').toBe(401);
  });

  test('a thrown error is a generic 500 that carries no data', async () => {
    const failed = await app.request(`${BASE}/broken`);
    expect(failed.status, 'CASA 3.1.3: a route that throws').toBe(500);
    const text = await failed.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    // The trace id finds the detail in the server's log; nothing else is said.
    expect(body, 'CASA 3.1.3: the 500 body').toEqual({ ...INTERNAL, trace_id: body.trace_id });
    expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(text).not.toMatch(/hunter2|ada@example|Error|at /);
  });
});

describe('CASA 3.1.4 IDOR', () => {
  let connectionId: string;
  let credentialId: string;
  let requestId: string;

  beforeAll(async () => {
    // Ada's calendar, Max's assistant, and its request Ada approves.
    const adaId = idOf('user', (await harness.storage.accounts.byEmail(ADMIN.email))!.id);
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    await harness.storage.system.connections.save({
      ownerId: adaId,
      connector: 'google',
      subject: 'g-ada',
      label: 'ada@example.com',
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: await vault.seal('ya29.test', `access:${adaId}:google:g-ada`),
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const listed = (await (await ada.request('/v1/connections')).json()) as {
      id: string;
      connector_slug: string;
    }[];
    connectionId = listed.find((c) => c.connector_slug === 'google_calendar')!.id;
    const token = await assistantToken(() => app, max, CLIENT, CALLBACK);
    credentialId = ((await (await max.request('/v1/credentials')).json()) as { id: string }[])[0]!
      .id;
    const asked = await toolCall(() => app, token, 'read_calendar', {
      target: ADMIN.email,
      show_titles: true,
      purpose: 'Find a time for lunch',
    });
    expect(asked).toMatchObject({ status: 'waiting' });
    requestId = asked.request_id as string;
    const [account] = await harness.storage.system.connections.list(adaId);
    const approved = await ada.json(`/v1/requests/${requestId}/approve`, {
      guardrails: { before_release: false },
      bindings: { calendars: ['primary'] },
      connection_ids: [account!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status).toBe(201);
  });

  test('another person’s connection is 404, and stays connected', async () => {
    const tries = [
      kim.request(`/v1/connections/${connectionId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visible_on_profile: true }),
      }),
      kim.request(`/v1/connections/${connectionId}`, { method: 'DELETE' }),
      kim.json(`/v1/connections/${connectionId}/remove`, {}),
      kim.request(`/v1/connections/${connectionId}/permissions`),
    ];
    for (const refused of await Promise.all(tries))
      expect(refused.status, "CASA 3.1.4: Kim on Ada's connection").toBe(404);
    const listed = (await (await ada.request('/v1/connections')).json()) as { id: string }[];
    expect(listed.map((c) => c.id)).toContain(connectionId);
  });

  test('another person’s assistant (credential) is 404, and stays connected', async () => {
    const deleted = await kim.request(`/v1/credentials/${credentialId}`, { method: 'DELETE' });
    expect(deleted.status, "CASA 3.1.4: Kim deleting Max's credential").toBe(404);
    const subscriptions = await kim.request(`/v1/credentials/${credentialId}/subscriptions`);
    expect(subscriptions.status, "CASA 3.1.4: Kim reading Max's subscriptions").toBe(404);
    expect(await (await max.request('/v1/credentials')).json()).toMatchObject([
      { id: credentialId, revoked_at: null },
    ]);
  });

  test('another person’s request is 404, and nothing is decided', async () => {
    expect(
      (await kim.request(`/v1/requests/${requestId}`)).status,
      "CASA 3.1.4: Kim reading Ada's request",
    ).toBe(404);
    expect(
      (await kim.json(`/v1/requests/${requestId}/deny`, {})).status,
      "CASA 3.1.4: Kim denying Ada's request",
    ).toBe(404);
    expect(
      (await kim.json(`/v1/requests/${requestId}/withdraw`, {})).status,
      "CASA 3.1.4: Kim withdrawing Max's request",
    ).toBe(404);
    // Max, who asked, sees it as Ada left it: approved, never withdrawn or denied.
    expect(await (await max.request(`/v1/requests/${requestId}`)).json()).toMatchObject({
      reason: 'request_approved',
      details: { grant_id: requestId, status: 'active' },
    });
  });

  test('another person’s grant is 404, and stays active', async () => {
    expect(
      (await kim.request(`/v1/grants/${requestId}`)).status,
      "CASA 3.1.4: Kim reading Ada's grant",
    ).toBe(404);
    expect(
      (await kim.json(`/v1/grants/${requestId}/revoke`, {})).status,
      "CASA 3.1.4: Kim revoking Ada's grant",
    ).toBe(404);
    expect(
      (await kim.json(`/v1/grants/${requestId}/end-quietly`, {})).status,
      "CASA 3.1.4: Kim ending Ada's grant",
    ).toBe(404);
    expect(await (await ada.request(`/v1/grants/${requestId}`)).json()).toMatchObject({
      id: requestId,
      status: 'active',
    });
  });
});

describe('CASA 3.1.5 CSRF', () => {
  const crossSite = { origin: EVIL, 'content-type': 'application/x-www-form-urlencoded' };

  test('a cross-site form post with the session cookie is refused with 403 on /v1', async () => {
    const refused = await kim.request('/v1/connections/google/start', {
      method: 'POST',
      headers: crossSite,
    });
    expect(refused.status, 'CASA 3.1.5: cross-site POST /v1 with a cookie').toBe(403);
    const deleted = await kim.request('/v1/me', { method: 'DELETE', headers: crossSite });
    expect(deleted.status, 'CASA 3.1.5: cross-site DELETE /v1/me with a cookie').toBe(403);
    expect((await kim.request('/v1/me')).status).toBe(200);
  });

  test('a cross-site sign-out is refused with 403, and the session stays', async () => {
    const refused = await kim.request('/auth/logout', { method: 'POST', headers: crossSite });
    expect(refused.status, 'CASA 3.1.5: cross-site POST /auth/logout').toBe(403);
    expect((await kim.request('/v1/me')).status).toBe(200);
  });

  test('the session cookie is SameSite=Lax', async () => {
    const signedIn = await new Browser(() => app).signIn('kim@example.com', 'kim-password-1');
    const session = signedIn.headers
      .getSetCookie()
      .find((line) => /^(__Secure-)?[\w.-]*session_token=/.test(line));
    expect(session, 'CASA 3.1.5: a session cookie is set').toBeDefined();
    expect(session, 'CASA 3.1.5: SameSite on the session cookie').toMatch(/;\s*SameSite=Lax\b/i);
  });
});

describe('CASA 3.1.6 no directory browsing', () => {
  test('/assets/ and paths under it that name no file answer 404 with no listing', async () => {
    for (const path of ['/assets/', '/assets', '/assets/fonts/']) {
      const response = await app.request(`${BASE}${path}`);
      expect(response.status, `CASA 3.1.6: GET ${path}`).toBe(404);
      const text = await response.text();
      expect(text, `CASA 3.1.6: GET ${path}`).not.toMatch(/index of|\.woff2|\.js\b|\.css\b/i);
    }
    // A way out of /assets/ is the app's, never a file or a listing.
    for (const path of ['/assets/%2e%2e/', '/assets/..%2f', '/assets/%2e%2e/%2e%2e/']) {
      const response = await app.request(`${BASE}${path}`);
      expect([302, 404], `CASA 3.1.6: GET ${path}`).toContain(response.status);
      if (response.status === 302) expect(response.headers.get('location')).toMatch(/^\/app(\/|$)/);
      const text = await response.text();
      expect(text, `CASA 3.1.6: GET ${path}`).not.toMatch(/index of|\.woff2|\.js\b|\.css\b/i);
    }
  });

  test('an unknown path is a 404, or for a browser the app, never a listing', async () => {
    const api = await app.request(`${BASE}/static/`);
    expect(api.status, 'CASA 3.1.6: GET /static/').toBe(404);
    expect(await api.json()).toMatchObject({ error: 'not_found' });
    const page = await app.request(`${BASE}/static/`, { headers: { accept: 'text/html' } });
    expect(page.status, 'CASA 3.1.6: a browser opening /static/').toBe(302);
    expect(page.headers.get('location')).toBe('/app');
  });
});

describe('CASA 3.2.1 only secure OAuth flows', () => {
  test('the authorization server offers only the code flow, with PKCE S256', async () => {
    const metadata = (await (
      await app.request(`${BASE}/.well-known/oauth-authorization-server/api/auth`)
    ).json()) as Record<string, unknown>;
    expect(metadata.response_types_supported, 'CASA 3.2.1: response_types_supported').toEqual([
      'code',
    ]);
    expect(
      metadata.code_challenge_methods_supported,
      'CASA 3.2.1: code_challenge_methods_supported',
    ).toEqual(['S256']);
    const grants = metadata.grant_types_supported as string[];
    expect(grants, 'CASA 3.2.1: no implicit grant').not.toContain('implicit');
    expect(grants, 'CASA 3.2.1: no password grant').not.toContain('password');
  });

  async function authorize(params: Record<string, string>): Promise<Response> {
    const verifier = randomToken(48);
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(verifier),
      code_challenge_method: 'S256',
      resource: MCP,
      ...params,
    });
    for (const [key, value] of Object.entries(params)) if (!value) query.delete(key);
    return kim.request(`/api/auth/oauth2/authorize?${query}`);
  }

  /** Whether an authorize answer gave out a code or token, rather than an error. */
  function issued(response: Response): boolean {
    const location = response.headers.get('location') ?? '';
    return /[?#&](code|access_token)=/.test(location) || location.includes('/app/consent');
  }

  test('the implicit flow (response_type=token) is refused', async () => {
    const response = await authorize({ response_type: 'token' });
    expect(issued(response), 'CASA 3.2.1: response_type=token').toBe(false);
    expect(response.headers.get('location') ?? '').not.toContain('access_token');
  });

  test('the password grant is refused', async () => {
    const response = await app.request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        username: 'kim@example.com',
        password: 'kim-password-1',
        client_id: CLIENT,
      }),
    });
    expect(response.status, 'CASA 3.2.1: grant_type=password').toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain('access_token');
  });

  test('PKCE is required: no code_challenge, or plain, gets no code', async () => {
    const without = await authorize({ code_challenge: '', code_challenge_method: '' });
    expect(issued(without), 'CASA 3.2.1: authorize without code_challenge').toBe(false);
    const plain = await authorize({
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'plain',
    });
    expect(issued(plain), 'CASA 3.2.1: code_challenge_method=plain').toBe(false);
  });

  test('a code without its verifier is refused at the token endpoint', async () => {
    const started = await authorize({});
    const consent = new URL(started.headers.get('location')!, BASE);
    const decided = (await (
      await kim.json('/api/auth/oauth2/consent', {
        accept: true,
        oauth_query: consent.search.slice(1),
      })
    ).json()) as { url: string };
    const code = new URL(decided.url).searchParams.get('code')!;
    const response = await app.request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: CALLBACK,
        client_id: CLIENT,
        resource: MCP,
      }),
    });
    expect(response.status, 'CASA 3.2.1: token exchange without code_verifier').toBe(400);
  });

  test('as a client, connecting Google uses the code flow with S256', async () => {
    const response = await kim.request('/v1/connections/google/start', { method: 'POST' });
    expect(response.status).toBe(303);
    const url = new URL(response.headers.get('location')!);
    expect(url.searchParams.get('response_type'), 'CASA 3.2.1: response_type to Google').toBe(
      'code',
    );
    expect(
      url.searchParams.get('code_challenge_method'),
      'CASA 3.2.1: code_challenge_method to Google',
    ).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('signing in with an ID token got elsewhere is refused', async () => {
    const response = await new Browser(() => app).json('/api/auth/sign-in/social', {
      provider: 'google',
      idToken: { token: 'eyJhbGciOiJSUzI1NiJ9.e30.c2ln' },
    });
    expect(response.status, 'CASA 3.2.1: sign-in with idToken').toBe(400);
    expect(await response.json()).toMatchObject({ code: 'id_token_sign_in_disabled' });
  });
});

describe('CASA 3.2.2 redirect_uri and state are validated', () => {
  test('the authorization server never redirects to a redirect_uri the client did not register', async () => {
    for (const redirectUri of [
      `${EVIL}/callback`,
      `${CALLBACK}/extra`,
      `${CALLBACK}?x=1`,
      'https://client.example.evil.example/callback',
    ]) {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT,
        redirect_uri: redirectUri,
        scope: 'openid',
        state: 's',
        code_challenge: await codeChallenge(randomToken(48)),
        code_challenge_method: 'S256',
        resource: MCP,
      });
      const response = await kim.request(`/api/auth/oauth2/authorize?${params}`);
      const location = response.headers.get('location') ?? '';
      expect(location.startsWith(redirectUri), `CASA 3.2.2: redirected to ${redirectUri}`).toBe(
        false,
      );
      expect(location, `CASA 3.2.2: ${redirectUri} reaches consent`).not.toContain('/app/consent');
    }
  });

  /** Starts connecting Google as `browser`; the state it was given. */
  async function start(browser: Browser): Promise<string> {
    const response = await browser.request('/v1/connections/google/start', { method: 'POST' });
    return new URL(response.headers.get('location')!).searchParams.get('state')!;
  }
  const callback = (browser: Browser, state: string, connector = 'google') =>
    browser.request(`/v1/connections/${connector}/callback?state=${state}&code=c-1`);
  const refusedState = async (response: Response) =>
    response.status === 400 && (await response.text()).includes('invalid_state');

  test('state is 32 random bytes, new for each attempt', async () => {
    const one = await start(kim);
    const two = await start(kim);
    expect(one, 'CASA 3.2.2: state is 32 bytes, base64url').toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(one).not.toBe(two);
  });

  test('state is bound to the person and the connector who started it, and works once', async () => {
    const state = await start(kim);
    expect(
      await refusedState(await callback(max, state)),
      "CASA 3.2.2: Max using Kim's state",
    ).toBe(true);
    expect(
      await refusedState(await callback(kim, state, 'microsoft')),
      'CASA 3.2.2: the state on another connector',
    ).toBe(true);
    // Kim's own return takes it (Google's token exchange then fails here, which is beside the point).
    expect(await refusedState(await callback(kim, state)), 'CASA 3.2.2: first use').toBe(false);
    expect(await refusedState(await callback(kim, state)), 'CASA 3.2.2: second use').toBe(true);
  });

  test('an unknown state is refused', async () => {
    expect(
      await refusedState(await callback(kim, randomToken())),
      'CASA 3.2.2: a made-up state',
    ).toBe(true);
  });

  test('state lasts 10 minutes', async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(started);
      const fresh = await start(kim);
      const stale = await start(kim);
      vi.setSystemTime(started + 10 * 60 * 1000 - 5_000);
      expect(
        await refusedState(await callback(kim, fresh)),
        'CASA 3.2.2: state just under 10 minutes old',
      ).toBe(false);
      vi.setSystemTime(started + 10 * 60 * 1000 + 5_000);
      expect(
        await refusedState(await callback(kim, stale)),
        'CASA 3.2.2: state just over 10 minutes old',
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('the page to come back to after sign-in is a path of the app only', async () => {
    for (const bad of [
      EVIL,
      '//evil.example/app',
      '/app//evil.example',
      '/appx',
      '/v1/me',
      'javascript:alert(1)',
      '/app/\\evil.example',
    ]) {
      expect(appPath(bad), `CASA 3.2.2: appPath(${bad})`).toBeUndefined();
      const location = (
        await app.request(`${BASE}/auth/login?return_to=${encodeURIComponent(bad)}`)
      ).headers.get('location')!;
      expect(location, `CASA 3.2.2: /auth/login?return_to=${bad}`).not.toContain('next=');
      expect(location).not.toContain('evil');
    }
    expect(appPath('/app/requests/r-1')).toBe('/app/requests/r-1');
    const good = await app.request(`${BASE}/auth/login?return_to=%2Fapp%2Fhome`);
    expect(good.headers.get('location')).toContain(`next=${encodeURIComponent('/app/home')}`);
  });
});

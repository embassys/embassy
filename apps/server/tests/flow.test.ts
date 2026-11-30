/**
 * The whole server as Claude and ChatGPT see it: discovery, client registration
 * (DCR and CIMD), sign-in, consent, tokens, and read_calendar over /mcp,
 * for the owner's own calendar and for another person on the server who asks.
 */
import { idOf } from '@embassys/storage';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring } from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import {
  createEmbassy,
  PAUSED_REFRESH_MS,
  pausedServices,
  pauseService,
  resumeService,
  type Embassy,
} from '../src/index.ts';
import { ADMIN, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const MCP = `${BASE}/mcp`;
const ISSUER = `${BASE}/api/auth`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CIMD_CLIENT = 'https://client.example/oauth/metadata.json';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let embassy: Embassy;
/** How many times the server called Google's APIs. */
let googleCalls = 0;
/** What the server asked Resend to send, once the admin set it up. */
const emails: { to: string[]; subject: string; text: string }[] = [];

/** Google and the CIMD client's metadata host, as far as the flow needs them. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  if (url.href === CIMD_CLIENT) {
    return Response.json({
      client_id: CIMD_CLIENT,
      client_name: 'Example Agent',
      client_uri: 'https://client.example',
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  }
  // An account connected before Embassys asked to list calendars reads its main one (D242).
  if (url.pathname.endsWith('/calendarList'))
    return Response.json(
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      { status: 403 },
    );
  if (url.hostname === 'www.googleapis.com') {
    googleCalls += 1;
    const event = {
      id: 'e1',
      summary: 'Dentist',
      start: { dateTime: '2026-10-20T09:00:00Z' },
      end: { dateTime: '2026-10-20T10:00:00Z' },
    };
    // A second event on 10 November 2030 only, for a read of two: a day no read
    // falls on by default, as a read with no `from` starts today.
    const second = {
      id: 'e2',
      summary: 'Standup',
      start: { dateTime: '2030-11-10T11:00:00Z' },
      end: { dateTime: '2030-11-10T11:30:00Z' },
    };
    // One event by ID, as a held read is read again for its check.
    if (url.pathname.endsWith('/events/e1')) return Response.json(event);
    if (url.pathname.endsWith('/events/e2')) return Response.json(second);
    if (url.searchParams.get('timeMin')?.startsWith('2030-11-10'))
      return Response.json({ items: [event, second] });
    return Response.json({ items: [event] });
  }
  if (url.hostname === 'gmail.googleapis.com') {
    // One message with one attachment, listed, read by ID and its file.
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'm1' }] });
    if (url.pathname.endsWith('/attachments/a-1'))
      return Response.json({ size: INVOICE.length, data: base64url(INVOICE) });
    if (url.pathname.endsWith('/messages/m1'))
      return Response.json({
        id: 'm1',
        threadId: 't-1',
        snippet: 'Your invoice',
        internalDate: String(Date.parse('2026-10-19T09:00:00Z')),
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: 'billing@acme.com' },
            { name: 'Subject', value: 'Invoice' },
          ],
          parts: [
            { mimeType: 'text/plain', body: { data: base64url('Hello') } },
            {
              mimeType: 'application/pdf',
              filename: 'invoice.pdf',
              body: { attachmentId: 'a-1', size: INVOICE.length },
            },
          ],
        },
      });
  }
  return new Response('unexpected', { status: 599 });
}

const INVOICE = 'pretend pdf bytes';
function base64url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_');
}

const owner = new Browser(() => app);

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
  });
  app = embassy.app;
  await setUp(owner);
  // Registration is off until the admin turns it on (D132).
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  const saved = await owner.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(saved.status).toBe(200);
});
afterAll(() => harness.close());

async function rpc(
  token: string,
  body: unknown,
): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const response = await app.request(MCP, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .at(-1)!
    : text;
  return JSON.parse(data) as { result?: Record<string, unknown> };
}

/**
 * Runs the authorization code flow for `clientId` and returns the token
 * response. With `consent: false` the person allowed the client before, so the
 * server answers with the code at once. `prompt` is sent as given.
 */
async function authorize(
  browser: Browser,
  clientId: string,
  redirectUri: string,
  { prompt, consent = true }: { prompt?: string; consent?: boolean } = {},
) {
  const verifier = randomToken(48);
  const state = randomToken();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    state,
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: MCP,
  });
  if (prompt) params.set('prompt', prompt);
  const start = await browser.request(`/api/auth/oauth2/authorize?${params}`);
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get('location')!, BASE);
  const back = consent ? await allow(browser, location, redirectUri) : location;
  expect(back.origin + back.pathname).toBe(redirectUri);
  expect(back.searchParams.get('state')).toBe(state);
  const token = await app.request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP,
    }),
  });
  expect(token.status).toBe(200);
  return (await token.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
}

/** Allows the client on the consent page `consent` leads to, and answers where it goes back to. */
async function allow(browser: Browser, consent: URL, redirectUri: string): Promise<URL> {
  expect(consent.pathname).toBe('/app/consent');
  const page = await browser.request(`${consent.pathname}${consent.search}`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('Connect');
  // The page names who is signed in, as the browser may be from before.
  const me = (await (await browser.request('/v1/me')).json()) as {
    email: string;
    display_name: string;
  };
  const asking = await browser.request(`/app/api/consent${consent.search}`);
  expect(await asking.json()).toMatchObject({
    signed_in: { name: me.display_name, email: me.email },
  });
  const decision = await browser.json('/api/auth/oauth2/consent', {
    accept: true,
    oauth_query: consent.search.slice(1),
  });
  expect(decision.status).toBe(200);
  const decided = (await decision.json()) as { redirect: boolean; url: string };
  const back = new URL(decided.url);
  expect(back.origin + back.pathname).toBe(redirectUri);
  return back;
}

describe('discovery', () => {
  test('an unauthenticated MCP call points at the resource metadata', async () => {
    const response = await app.request(MCP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test('resource and authorization server metadata', async () => {
    const resource = await (
      await app.request(`${BASE}/.well-known/oauth-protected-resource/mcp`)
    ).json();
    expect(resource).toMatchObject({ resource: MCP, authorization_servers: [ISSUER] });
    const server = (await (
      await app.request(`${BASE}/.well-known/oauth-authorization-server/api/auth`)
    ).json()) as Record<string, unknown>;
    expect(server).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      registration_endpoint: `${ISSUER}/oauth2/register`,
      client_id_metadata_document_supported: true,
    });
    expect(server.code_challenge_methods_supported).toContain('S256');
  });
});

describe('sign-in', () => {
  test('nobody can sign up; the admin from setup is signed in', async () => {
    const refused = await new Browser(() => app).json('/api/auth/sign-up/email', {
      email: 'stranger@example.com',
      password: 'password-123456',
      name: 's',
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await (await owner.request('/v1/me')).json()).toMatchObject({ email: ADMIN.email });
  });

  test('pages render with a strict content security policy', async () => {
    const login = await new Browser(() => app).request('/app/login');
    expect(login.status).toBe(200);
    expect(login.headers.get('content-security-policy')).toMatch(/script-src [^;]*'nonce-/);
    // Home is the web app, which names the MCP address from its setup.
    expect((await owner.request('/')).headers.get('location')).toBe('/app/home');
    expect(await (await owner.request('/app/api/setup')).json()).toMatchObject({ mcp_url: MCP });
  });
});

describe('a client on the person’s own computer (localhost redirects)', () => {
  const register = (body: Record<string, unknown>) =>
    app.request(`${ISSUER}/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...body,
      }),
    });

  test('a public client with loopback redirects registers as native and gets a token', async () => {
    for (const callback of [
      'http://localhost:53682/callback',
      'http://127.0.0.1:53682/callback',
      'http://[::1]:53682/callback',
    ]) {
      const registered = await register({
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      });
      expect(registered.status, callback).toBe(201);
      const client = (await registered.json()) as { client_id: string };
      const tokens = await authorize(owner, client.client_id, callback);
      expect(tokens.token_type.toLowerCase()).toBe('bearer');
    }
  });

  test('plain http elsewhere, or a confidential client, is still refused', async () => {
    const elsewhere = await register({
      redirect_uris: ['http://example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(elsewhere.status).toBe(400);
    const mixed = await register({
      redirect_uris: ['http://localhost:53682/callback', 'http://example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(mixed.status).toBe(400);
    const confidential = await register({
      redirect_uris: ['http://localhost:53682/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(confidential.status).toBe(400);
  });
});

describe('Claude-style client (dynamic registration)', () => {
  let tokens: { access_token: string; refresh_token: string; token_type: string };

  test('registers, gets consent and a token bound to /mcp', async () => {
    const registered = await app.request(`${ISSUER}/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: [CLAUDE_CALLBACK],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as { client_id: string };
    tokens = await authorize(owner, client.client_id, CLAUDE_CALLBACK);
    expect(tokens.token_type.toLowerCase()).toBe('bearer');
    const [, payload] = tokens.access_token.split('.');
    expect(JSON.parse(atob(payload!.replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({
      iss: ISSUER,
      aud: expect.arrayContaining([MCP]),
    });
  });

  test('reads the calendar over MCP once Google is connected', async () => {
    const init = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'claude-ai', version: '0.1.0' },
      },
    });
    expect(init.result).toMatchObject({ serverInfo: { name: 'embassy' } });

    const before = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'read_calendar', arguments: { show_titles: true, target: ADMIN.email } },
    });
    // Nothing to read yet: the request waits for an account.
    expect(before.result).toMatchObject({ structuredContent: { status: 'waiting' } });

    const [user] = await harness.db.select().from(schema.user);
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    await harness.storage.system.connections.save({
      ownerId: idOf('user', user!.id),
      connector: 'google',
      subject: 'g-1',
      label: 'owner@gmail.com',
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      accessToken: await vault.seal('ya29.test', `access:${user!.id}:google:g-1`),
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const after = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read_calendar', arguments: { show_titles: true, target: ADMIN.email } },
    });
    expect(after.result).toMatchObject({
      structuredContent: { data: { records: [{ title: 'Dentist' }] } },
    });
    const [latest] = await harness.storage.system.accessLog.list(idOf('user', user!.id));
    expect(latest).toMatchObject({ outcome: 'ok', records: 1 });

    // Without target, the user's own data: whoever the token signs in.
    const own = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read_calendar', arguments: { show_titles: true } },
    });
    expect(own.result).toMatchObject({
      structuredContent: { data: { records: [{ title: 'Dentist' }] } },
    });
    // A name the assistant remembers wrongly is refused, saying to leave target out.
    const wrong = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'read_calendar', arguments: { show_titles: true, target: 'someone-else' } },
    });
    expect(JSON.stringify(wrong.result)).toContain('leave target out');
  });

  test('with own assistants set to wait, the owner approves their own request first', async () => {
    const set = (on: boolean) =>
      owner.request('/v1/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ require_own_agent_approval: on }),
      });
    const on = await set(true);
    expect(await on.json()).toMatchObject({ require_own_agent_approval: true });
    // Start from no own permission, as if none was given yet.
    await harness.db.delete(schema.permissions);
    const read = () =>
      rpc(tokens.access_token, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'read_calendar', arguments: { show_titles: true } },
      });
    const waiting = await read();
    expect(waiting.result).toMatchObject({ structuredContent: { status: 'waiting' } });
    const [user] = await harness.db.select().from(schema.user);
    const [request] = await harness.storage.system.permissions.list({
      ownerId: idOf('user', user!.id),
    });
    expect(request).toMatchObject({ status: 'pending' });
    expect(request!.holderId).toBe(request!.ownerId);
    // Turned off, asking again approves it at once.
    expect(await (await set(false)).json()).toMatchObject({ require_own_agent_approval: false });
    expect((await read()).result).toMatchObject({
      structuredContent: { data: { records: [{ title: 'Dentist' }] } },
    });
  });

  test('the tools say to leave target out for the user’s own data, and do not require it', async () => {
    const listed = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/list',
    });
    const tools = (
      listed.result as { tools: { name: string; inputSchema: Record<string, unknown> }[] }
    ).tools;
    const calendar = tools.find((tool) => tool.name === 'read_calendar')!;
    expect((calendar.inputSchema.required as string[] | undefined) ?? []).not.toContain('target');
    const target = (calendar.inputSchema.properties as Record<string, { description: string }>)
      .target!;
    expect(target.description).toMatch(/^Leave out for the user's own data/);
  });

  test('a service the admin turns off is refused before Google is called, until it is on', async () => {
    const read = (id: number) =>
      rpc(tokens.access_token, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read_calendar', arguments: { show_titles: true, target: ADMIN.email } },
      });
    const flags = async () =>
      Object.fromEntries(
        (
          (await (await owner.request('/v1/connections')).json()) as {
            connector_slug: string;
            integration_disabled: boolean;
          }[]
        ).map((c) => [c.connector_slug, c.integration_disabled]),
      );
    const services = async () =>
      (
        (await (await owner.request('/v1/admin')).json()) as {
          connectors: { services: { slug: string; on: boolean }[] }[];
        }
      ).connectors[0]!.services;
    const offered = async () =>
      (
        (await (await owner.request('/app/api/setup')).json()) as {
          connectors: { slug: string }[];
        }
      ).connectors.map((c) => c.slug);
    const off = await owner.json('/v1/admin/services/google_calendar/off', {});
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ notice: expect.stringContaining('is off') });
    expect(await services()).toContainEqual({
      slug: 'google_calendar',
      name: 'Google Calendar',
      on: false,
    });
    expect(await flags()).toMatchObject({ google_calendar: true, google_gmail: false });
    expect(await offered()).not.toContain('google_calendar');
    expect(await offered()).toContain('google_gmail');

    const calls = googleCalls;
    const refused = await read(4);
    expect(refused.result).toMatchObject({
      isError: true,
      structuredContent: { error: 'integration_disabled:google_calendar' },
    });
    expect(JSON.stringify(refused.result)).toContain('turned this service off');
    expect(googleCalls).toBe(calls);
    const [user] = await harness.db.select().from(schema.user);
    const [latest] = await harness.storage.system.accessLog.list(idOf('user', user!.id));
    expect(latest).toMatchObject({ outcome: 'integration_disabled:google_calendar' });

    // A new account is not connected to it either.
    const started = await owner.json('/v1/connections/start', {
      connector_slug: 'google_calendar',
      redirect_uri: `${BASE}/app/connections/callback`,
    });
    expect(started.status).toBe(503);
    expect(await started.json()).toMatchObject({ reason: 'integration_disabled:google_calendar' });
    // The setup guide's connect, for every kind at once, asks Google only for the ones on.
    const guide = await owner.form('/v1/connections/google/start', {});
    expect(guide.status).toBe(303);
    const scopes = new URL(guide.headers.get('location')!).searchParams.get('scope')!;
    expect(scopes).toContain('gmail');
    expect(scopes).not.toContain('calendar');

    const on = await owner.json('/v1/admin/services/google_calendar/on', {});
    expect(on.status).toBe(200);
    expect(await flags()).toMatchObject({ google_calendar: false });
    expect(await offered()).toContain('google_calendar');
    expect((await read(5)).result).toMatchObject({
      structuredContent: { data: { records: [{ title: 'Dentist' }] } },
    });
  });

  test('an operator pauses a service while the server runs, and resumes it (D77)', async () => {
    const read = (id: number) =>
      rpc(tokens.access_token, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read_calendar', arguments: { show_titles: true, target: ADMIN.email } },
      });
    const settings = harness.storage.system.settings;
    // Every instance reads the list again within the refresh interval.
    let now = performance.now();
    const later = () => {
      now += PAUSED_REFRESH_MS + 1;
      vi.spyOn(performance, 'now').mockReturnValue(now);
    };
    try {
      expect(await pauseService(settings, 'google_calendar', 'Google outage')).toBe(true);
      expect(await pauseService(settings, 'google_calendar')).toBe(false);
      expect(await pausedServices(settings)).toMatchObject({
        google_calendar: { reason: 'Google outage' },
      });
      later();
      const calls = googleCalls;
      const refused = await read(20);
      expect(refused.result).toMatchObject({
        isError: true,
        structuredContent: { error: 'integration_disabled:google_calendar' },
      });
      expect(googleCalls).toBe(calls);
      // The reason is for the operators only.
      expect(JSON.stringify(refused.result)).not.toContain('Google outage');
      const started = await owner.json('/v1/connections/start', {
        connector_slug: 'google_calendar',
        redirect_uri: `${BASE}/app/connections/callback`,
      });
      expect(started.status).toBe(503);

      expect(await resumeService(settings, 'google_calendar')).toBe(true);
      expect(await resumeService(settings, 'google_calendar')).toBe(false);
      later();
      expect((await read(21)).result).toMatchObject({
        structuredContent: { data: { records: [{ title: 'Dentist' }] } },
      });
    } finally {
      vi.restoreAllMocks();
    }
    await expect(pauseService(settings, 'Not A Slug')).rejects.toThrow('not a service slug');
  });

  test('only an admin turns a service off, and only one the server has', async () => {
    expect((await owner.json('/v1/admin/services/google_photos/off', {})).status).toBe(404);
    const stranger = new Browser(() => app);
    expect(
      (await stranger.json('/v1/admin/services/google_gmail/off', {})).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await (await owner.request('/v1/connections')).json()).not.toContainEqual(
      expect.objectContaining({ integration_disabled: true }),
    );
  });

  test('refreshes its token', async () => {
    const response = await app.request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: (
          JSON.parse(
            atob(tokens.access_token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')),
          ) as { azp: string }
        ).azp,
        resource: MCP,
      }),
    });
    expect(response.status).toBe(200);
    const refreshed = (await response.json()) as { access_token: string };
    expect(
      (
        await rpc(refreshed.access_token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        })
      ).result,
    ).toHaveProperty('tools');
  });

  test('a forged token is refused', async () => {
    const forged = `${tokens.access_token.slice(0, -4)}AAAA`;
    const response = await app.request(MCP, {
      method: 'POST',
      headers: { authorization: `Bearer ${forged}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});

describe('client ID metadata document (CIMD) client', () => {
  test('authorizes with its URL as client_id', async () => {
    const tokens = await authorize(owner, CIMD_CLIENT, 'https://client.example/callback');
    const list = await rpc(tokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect((list.result!.tools as { name: string }[]).map((t) => t.name)).toEqual([
      'read_calendar',
      'write_calendar',
      'update_calendar',
      'read_email',
      'send_email',
      'read_doc',
      'write_doc',
      'read_location',
      // Outlook's; Gmail's needs its own setting (D261).
      'update_email',
      'read_tasks',
      'write_task',
      'update_task',
      'get_record_details',
      'get_attachment_download',
      'list_grants',
      'revoke_grant',
    ]);
  });
});

describe('an assistant allowed before (D125)', () => {
  /** Registers a client, as Claude and ChatGPT do, and answers its client_id. */
  async function register(redirects: string[], name = 'Remembered') {
    const registered = await app.request(`${ISSUER}/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: redirects,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(registered.status).toBe(201);
    return ((await registered.json()) as { client_id: string }).client_id;
  }

  /** Where the server sends the browser for an authorization of `clientId`. */
  async function start(clientId: string, redirectUri: string, prompt?: string) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(randomToken(48)),
      code_challenge_method: 'S256',
      resource: MCP,
    });
    if (prompt) params.set('prompt', prompt);
    const response = await owner.request(`/api/auth/oauth2/authorize?${params}`);
    expect(response.status).toBe(302);
    return new URL(response.headers.get('location')!, BASE);
  }

  test('the first time shows consent, later ones go straight back, prompt=consent always asks', async () => {
    const client = await register([CLAUDE_CALLBACK]);
    await authorize(owner, client, CLAUDE_CALLBACK);
    const again = await authorize(owner, client, CLAUDE_CALLBACK, { consent: false });
    expect(again.token_type.toLowerCase()).toBe('bearer');
    // prompt=consent forces the page, as Claude's every authorization does.
    expect((await start(client, CLAUDE_CALLBACK, 'consent')).pathname).toBe('/app/consent');
    await authorize(owner, client, CLAUDE_CALLBACK, { prompt: 'consent' });
    await authorize(owner, client, CLAUDE_CALLBACK, { consent: false });
    // Another client, even with the same name and redirect, is asked about.
    const other = await register([CLAUDE_CALLBACK]);
    expect((await start(other, CLAUDE_CALLBACK)).pathname).toBe('/app/consent');
  });

  test('signing in first goes straight back too', async () => {
    const client = await register([CLAUDE_CALLBACK]);
    await authorize(owner, client, CLAUDE_CALLBACK);
    const browser = new Browser(() => app);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client,
      redirect_uri: CLAUDE_CALLBACK,
      scope: 'openid profile email offline_access',
      state: 's',
      code_challenge: await codeChallenge(randomToken(48)),
      code_challenge_method: 'S256',
      resource: MCP,
    });
    const login = new URL(
      (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
      BASE,
    );
    expect(login.pathname).toBe('/app/login');
    const signedIn = await browser.json('/api/auth/sign-in/email', {
      email: ADMIN.email,
      password: ADMIN.password,
      oauth_query: login.search.slice(1),
    });
    expect(signedIn.status).toBe(200);
    const back = new URL(((await signedIn.json()) as { url: string }).url);
    expect(back.origin + back.pathname).toBe(CLAUDE_CALLBACK);
    expect(back.searchParams.get('code')).toBeTruthy();
  });

  test('a redirect URI it was not allowed for asks again', async () => {
    const second = 'https://client.example/second';
    const client = await register([CLAUDE_CALLBACK, second]);
    await authorize(owner, client, CLAUDE_CALLBACK);
    expect((await start(client, second)).pathname).toBe('/app/consent');
    await authorize(owner, client, second);
    await authorize(owner, client, second, { consent: false });
  });

  test('an app on the person’s computer is remembered whatever loopback port it picks', async () => {
    const client = await register(
      ['http://127.0.0.1/callback', 'http://127.0.0.1/other'],
      'Claude Code',
    );
    await authorize(owner, client, 'http://127.0.0.1:53682/callback');
    await authorize(owner, client, 'http://127.0.0.1:61001/callback', { consent: false });
    expect((await start(client, 'http://127.0.0.1:53682/other')).pathname).toBe('/app/consent');
  });

  test('a disconnected assistant asks again, and is remembered once allowed again', async () => {
    const client = await register([CLAUDE_CALLBACK]);
    await authorize(owner, client, CLAUDE_CALLBACK);
    const listed = (await (await owner.request('/v1/credentials')).json()) as {
      id: string;
      client_id: string;
    }[];
    const assistant = listed.find((one) => one.client_id === client)!;
    expect(
      (await owner.request(`/v1/credentials/${assistant.id}`, { method: 'DELETE' })).status,
    ).toBe(204);
    expect((await start(client, CLAUDE_CALLBACK)).pathname).toBe('/app/consent');
    // A silent request gets no code: an error goes back instead.
    const silent = await start(client, CLAUDE_CALLBACK, 'none');
    expect(silent.searchParams.get('code')).toBeNull();
    expect(silent.searchParams.get('error')).toBeTruthy();
    // Allowing it on the consent page alone leaves it disconnected, so it asks each time.
    await authorize(owner, client, CLAUDE_CALLBACK);
    expect((await start(client, CLAUDE_CALLBACK)).pathname).toBe('/app/consent');
    expect((await owner.json(`/v1/credentials/${assistant.id}/allow`, {})).status).toBe(200);
    await authorize(owner, client, CLAUDE_CALLBACK, { consent: false });
  });
});

describe('connecting Google', () => {
  test("start redirects to Google with PKCE and the server's callback", async () => {
    const response = await owner.request('/v1/connections/google/start', { method: 'POST' });
    expect(response.status).toBe(303);
    const url = new URL(response.headers.get('location')!);
    expect(url.host).toBe('accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/v1/connections/google/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  test('a cross-site start is refused', async () => {
    const response = await app.request(`${BASE}/v1/connections/google/start`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
    });
    expect(response.status).toBe(403);
  });
});

describe('another person on the server', () => {
  const member = new Browser(() => app);
  let token: string;

  async function readAdmin(args: Record<string, unknown> = {}) {
    const call = await rpc(token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'read_calendar',
        arguments: { show_titles: true, target: 'admin', from: '2026-10-20T00:00:00Z', ...args },
      },
    });
    return call.result!.structuredContent as Record<string, unknown>;
  }

  test('asks the admin, who is emailed and approves in the app, and the read runs', async () => {
    const mail = await owner.json('/v1/admin/mail', {
      apiKey: 're_test',
      from: 'Embassy <auth@example.com>',
    });
    expect(mail.status).toBe(200);
    const page = await owner.json('/v1/admin/invites', {
      email: 'max@example.com',
      role: 'member',
    });
    const link = await linkOf(page);
    const accepted = await member.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Max',
      password: 'member-password-1',
    });
    expect(accepted.status).toBe(200);
    expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
    expect(await (await member.request('/v1/me')).json()).toMatchObject({ handle: 'max' });
    expect(await (await owner.request('/v1/me')).json()).toMatchObject({ handle: 'admin' });
    token = (await authorize(member, CIMD_CLIENT, 'https://client.example/callback')).access_token;

    const asked = await readAdmin({ purpose: 'Find a time for lunch' });
    expect(asked).toMatchObject({
      status: 'waiting',
      owner: { handle: 'admin', display_name: ADMIN.name },
    });
    const id = asked.request_id as string;

    // The app's Home lists the assistant the member let in.
    const assistants = (await (await member.request('/v1/credentials')).json()) as Record<
      string,
      unknown
    >[];
    expect(assistants).toMatchObject([
      { name: 'Example Agent', kind: 'mcp_client', client_id: CIMD_CLIENT, revoked_at: null },
    ]);
    expect(assistants[0]!.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    // The owner is emailed who asks, with the address they sign in with
    // (D139), and what, never what the assistant wrote.
    await embassy.idle();
    const email = emails.find((e) => e.subject.includes('assistant'))!;
    expect(email).toMatchObject({
      to: [ADMIN.email],
      subject: "Max's assistant wants to see your calendar (max@example.com)",
    });
    expect(email.text).toContain('Max signs in to localhost:8787 as max@example.com.');
    // The request page reads who asks as checked, for the owner only.
    expect(await (await owner.request(`/app/api/requests/${id}/asker`)).json()).toEqual({
      name: 'Max',
      address: 'max@example.com',
      server: null,
    });
    expect((await member.request(`/app/api/requests/${id}/asker`)).status).toBe(404);
    // The link opens the request in the web app.
    expect(email.text).toContain(`\n${BASE}/app/requests/${id}\n`);
    expect(email.text).not.toContain('lunch');
    expect((await owner.request('/v1/requests?status=pending')).headers.get('x-total-count')).toBe(
      '1',
    );

    // Old links open the app's page for each side, and come back after sign-in.
    const opened = async (browser: Browser) =>
      (await browser.request(`/requests/${id}`)).headers.get('location');
    expect(await opened(owner)).toBe(`/app/requests/${id}`);
    expect(await opened(member)).toBe(`/app/shared/requests/${id}`);
    expect(await opened(new Browser(() => app))).toBe(
      `/auth/login?return_to=${encodeURIComponent(`/app/requests/${id}`)}`,
    );
    // What the app shows on either side.
    expect(await (await owner.request(`/v1/requests/${id}`)).json()).toMatchObject({
      id,
      status: 'pending',
      purpose: 'Find a time for lunch',
      agent_name: 'Example Agent',
      requester: { handle: 'max' },
    });
    expect(await (await member.request(`/v1/requests/${id}`)).json()).toMatchObject({
      id,
      status: 'pending',
    });
    // The calendar the owner would choose when approving.
    expect(await (await owner.request('/v1/connections')).json()).toContainEqual(
      expect.objectContaining({
        connector_slug: 'google_calendar',
        external_account_label: 'owner@gmail.com',
      }),
    );

    const given = (await (await owner.request('/v1/requests')).json()) as Record<string, unknown>[];
    expect(given).toMatchObject([
      {
        id,
        status: 'pending',
        requester: { handle: 'max', display_name: 'Max' },
        purpose: 'Find a time for lunch',
        agent_client_id: CIMD_CLIENT,
        agent_name: 'Example Agent',
      },
    ]);
    // Only the owner decides.
    expect(
      (await member.json(`/v1/requests/${id}/approve`, { connection_ids: ['x'] })).status,
    ).toBe(404);
    const [account] = (await harness.storage.system.connections.list(
      idOf('user', (given[0]!.owner as { id: string }).id),
    ))!;
    const approved = await owner.json(`/v1/requests/${id}/approve`, {
      guardrails: { before_release: false },
      bindings: { calendars: ['primary'] },
      connection_ids: [account!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status).toBe(201);
    expect(await approved.json()).toMatchObject({ status: 'active', once: false });

    expect(await readAdmin()).toMatchObject({
      status: 'succeeded',
      data: { records: [{ title: 'Dentist' }] },
      owner: { handle: 'admin' },
      request_id: id,
    });
    const [latest] = await harness.storage.system.accessLog.list(
      idOf('user', (given[0]!.owner as { id: string }).id),
    );
    expect(latest).toMatchObject({ outcome: 'ok', permissionId: id, actor: CIMD_CLIENT });

    // People and Activity are the app's; the old pages lead there.
    expect((await owner.request('/permissions')).headers.get('location')).toBe(
      '/app/people?side=yours',
    );
    expect((await owner.request('/activity')).headers.get('location')).toBe('/app/activity');
    // The admin's own permission, from the read above, is listed too.
    const shared = (await (await owner.request('/v1/access?role=owner')).json()) as {
      grants: unknown[];
    };
    expect(shared.grants).toContainEqual(
      expect.objectContaining({
        grant_id: id,
        requester: expect.objectContaining({ handle: 'max' }),
      }),
    );
    expect(await (await member.request('/v1/access?role=requester')).json()).toMatchObject({
      grants: [{ grant_id: id, owner: { handle: 'admin' } }],
    });
    const week = await member.request('/v1/access-log/days?role=requester&days=7&tz=UTC');
    expect(await week.json()).toMatchObject({ allowed: 1, people: 1 });

    // The assistant lists the same, with `list_grants`' filters, and that it can use it.
    const listGrants = async (args: Record<string, unknown>) =>
      (
        await rpc(token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_grants', arguments: args },
        })
      ).result!.structuredContent as { grants: Record<string, unknown>[]; next_cursor: unknown };
    expect(await listGrants({ target: 'admin' })).toMatchObject({
      grants: [
        {
          grant_id: id,
          template: 'calendar.read@1',
          usable_by_this_agent: true,
          this_assistant: 'allowed',
          review_requirements: { before_release: false },
        },
      ],
      next_cursor: null,
    });
    expect((await listGrants({ template: 'email.search@5' })).grants).toEqual([]);
    expect((await listGrants({ role: 'owner' })).grants).toEqual([]);
    // The grant names the assistant that asked for it, by its credential.
    expect(await (await member.request(`/v1/grants/${id}`)).json()).toMatchObject({
      requested_by_credential_id: assistants[0]!.id,
    });
  });

  test('a revoked permission asks again', async () => {
    const received = (await (await member.request('/v1/grants?status=active')).json()) as {
      id: string;
    }[];
    const live = received[0]!;
    const revoked = await member.json(`/v1/grants/${live.id}/revoke`, {});
    expect(await revoked.json()).toMatchObject({ status: 'revoked' });
    expect(await readAdmin()).toMatchObject({ status: 'waiting' });
    const [waiting] = (await (await owner.request('/v1/requests?status=pending')).json()) as {
      id: string;
    }[];
    expect((await owner.json(`/v1/requests/${waiting!.id}/deny`, {})).status).toBe(200);
    expect(await readAdmin({ request_id: waiting!.id })).toMatchObject({ status: 'declined' });
    expect(await (await owner.request(`/v1/requests/${waiting!.id}`)).json()).toMatchObject({
      status: 'denied',
    });
  });

  test('emails the owner at most five times an hour about one person (D136)', async () => {
    const before = emails.length;
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'])
      expect(await readAdmin({ from: `${day}T00:00:00Z` })).toMatchObject({ status: 'waiting' });
    await embassy.idle();
    // Two requests from Max went out already; the fifth this hour is the last emailed.
    expect(emails.length - before).toBe(3);
    expect((await owner.request('/v1/requests?status=pending')).headers.get('x-total-count')).toBe(
      '4',
    );
  });

  test('the review API answers in the contract’s shapes', async () => {
    const list = await owner.request('/v1/reviews');
    expect(await list.json()).toEqual([]);
    expect(list.headers.get('x-total-count')).toBe('0');
    expect((await owner.request('/v1/reviews?limit=0')).status).toBe(422);
    expect(await (await owner.request('/v1/reviews?cursor=nope')).json()).toMatchObject({
      error: 'bad_request',
      reason: 'cursor_invalid',
    });
    expect((await new Browser(() => app).json('/v1/reviews/nope', { approve: true })).status).toBe(
      401,
    );
    const missing = await owner.request('/v1/reviews/nope');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: 'not_found',
      reason: 'review_not_found',
      trace_id: expect.any(String),
    });
    expect((await owner.json('/v1/reviews/nope', { approve: true })).status).toBe(404);
    const unknownField = await owner.json('/v1/reviews/nope', { approve: true, extra: 1 });
    expect(unknownField.status).toBe(422);
  });

  test('parts the owner leaves out on approving are not shared', async () => {
    const asked = await readAdmin({ from: '2026-10-19T00:00:00Z' });
    expect(asked).toMatchObject({ status: 'waiting' });
    const id = asked.request_id as string;
    const ownerId = (await harness.storage.system.permissions.get(idOf('permission', id)))!.ownerId;
    const [account] = await harness.storage.system.connections.list(ownerId);
    const approve = (returned_fields: string[]) =>
      owner.json(`/v1/requests/${id}/approve`, {
        guardrails: { before_release: false },
        bindings: { calendars: ['primary'] },
        connection_ids: [account!.id],
        returned_fields,
      });
    // Nothing but the ID would be useless, so it is refused.
    const empty = await approve(['id']);
    expect(empty.status).toBe(422);
    expect(await empty.json()).toMatchObject({ reason: 'no_fields_left' });

    const approved = await approve(['id', 'title', 'time', 'status', 'attendees', 'meeting_url']);
    expect(approved.status).toBe(201);
    expect(await approved.json()).toMatchObject({
      returned_fields: ['id', 'title', 'time', 'status', 'attendees', 'meeting_url'],
    });
    const call = await rpc(token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'read_calendar',
        arguments: { show_titles: true, target: 'admin', from: '2026-10-19T00:00:00Z' },
      },
    });
    const result = call.result as {
      structuredContent: { data: { records: Record<string, unknown>[] } };
      content: { text: string }[];
    };
    const [event] = result.structuredContent.data.records;
    expect(event).toMatchObject({ id: 'e1', title: 'Dentist' });
    expect(event).not.toHaveProperty('location');
    expect(event).not.toHaveProperty('description');
    expect(JSON.stringify(result)).not.toContain('"location"');

    // The access log has the parts that use returned, recorded when it ran.
    const shared = ['id', 'title', 'time', 'status', 'attendees', 'meeting_url'];
    const rows = (await (await owner.request(`/v1/grants/${id}/access-log`)).json()) as {
      outcome: string;
    }[];
    expect(rows.filter((row) => row.outcome === 'ok')).toEqual([
      expect.objectContaining({ action: 'query', fields_returned: shared, caller_params: {} }),
    ]);
    const [recorded] = await harness.storage.system.accessLog.page({
      permissionId: idOf('permission', id),
      limit: 1,
    });
    expect(recorded).toMatchObject({ outcome: 'ok', action: 'query', fields: shared });
  });

  test('a share link the admin made is read by the assistant through the link, and saved', async () => {
    const connections = (await (await owner.request('/v1/connections')).json()) as {
      id: string;
      connector_slug: string;
    }[];
    const calendar = connections.find((c) => c.connector_slug === 'google_calendar')!;
    const params = {
      window: { start: '2026-10-20T00:00:00Z', end: '2026-10-21T00:00:00Z' },
      show_titles: true,
    };
    const made = await owner.json('/v1/share-links', {
      template: 'calendar.read@1',
      connection_id: calendar.id,
      params,
      bindings: { calendars: ['primary'] },
      expires_in_hours: 24,
      max_uses: 2,
      returned_fields: ['id', 'title', 'time', 'status'],
    });
    expect(made.status).toBe(201);
    const { token: linkToken, link } = (await made.json()) as {
      token: string;
      link: { id: string };
    };
    const range = { from: '2026-10-20T00:00:00Z', to: '2026-10-21T00:00:00Z', show_titles: true };
    const readWith = async (target: string, args: Record<string, unknown>) =>
      (
        await rpc(token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_calendar', arguments: { target, ...args } },
        })
      ).result as { structuredContent: Record<string, unknown>; isError?: boolean };
    // The assistant passes the link the member was sent; reading it saves it.
    const first = await readWith(`${BASE}/app/share#${linkToken}`, range);
    expect(first.structuredContent).toMatchObject({
      status: 'succeeded',
      owner: { handle: 'admin' },
      data: { records: [{ id: 'e1', title: 'Dentist' }] },
    });
    expect(first.structuredContent).not.toHaveProperty('request_id');
    expect(JSON.stringify(first.structuredContent)).not.toContain('"description"');
    const listed = (
      await rpc(token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_grants', arguments: { target: 'admin' } },
      })
    ).result!.structuredContent as {
      saved_links: { id: string; target: string; params: unknown }[];
    };
    expect(listed.saved_links).toMatchObject([
      { target: expect.stringMatching(/^link:/), kind: 'saved_link', params, remaining_uses: 1 },
    ]);
    const [saved] = listed.saved_links;
    // By its target too, until its uses run out.
    expect((await readWith(saved!.target, range)).structuredContent).toMatchObject({
      status: 'succeeded',
    });
    const spent = await readWith(saved!.target, range);
    expect(spent).toMatchObject({ isError: true, structuredContent: { error: 'link_exhausted' } });
    // Other inputs are refused, whatever is left.
    const other = await readWith(saved!.target, { ...range, show_titles: false });
    expect(other).toMatchObject({
      isError: true,
      structuredContent: { error: 'share_link_input_mismatch' },
    });
    // The admin sees two reads through the link, by nobody they can name.
    const week = (await (
      await owner.request('/v1/access-log/days?role=owner&days=7&tz=UTC')
    ).json()) as { through_links: number };
    expect(week.through_links).toBe(2);
    const uses = await harness.storage.system.accessLog.page({
      permissionId: idOf('shareLink', link.id),
      limit: 10,
    });
    expect(uses.map((u) => [u.outcome, u.requesterId])).toEqual([
      ['ok', null],
      ['ok', null],
    ]);
  });

  test('the owner checks each result before it is shared, after the holder when they check too', async () => {
    const ownerId = (await (await owner.request('/v1/me')).json()) as { id: string };
    const [account] = await harness.storage.system.connections.list(idOf('user', ownerId.id));
    const approve = (id: string, extra: object = {}) =>
      owner.json(`/v1/requests/${id}/approve`, {
        guardrails: { before_release: false },
        bindings: { calendars: ['primary'] },
        connection_ids: [account!.id],
        ...extra,
      });
    const from = '2026-10-17T00:00:00Z';
    const id = (await readAdmin({ from })).request_id as string;
    const approved = await approve(id, { guardrails: { before_release: true } });
    expect(approved.status).toBe(201);
    expect(await approved.json()).toMatchObject({ review_available: false });

    // Read, but held for the owner: the assistant gets nothing yet.
    const held = await readAdmin({ from });
    expect(held).toMatchObject({ status: 'pending_review', stage: 'result_review' });
    expect(held).not.toHaveProperty('checked_by');
    expect(JSON.stringify(held)).not.toContain('Dentist');
    const reviewId = held.review_id as string;
    expect(await readAdmin({ from })).toMatchObject({
      status: 'pending_review',
      review_id: reviewId,
    });

    // The owner sees what would be shared, from which account; the holder does not.
    expect(await (await owner.request('/v1/reviews')).json()).toContainEqual(
      expect.objectContaining({
        review_id: reviewId,
        effect: 'read',
        yours: false,
        account: 'owner@gmail.com',
        requester: expect.objectContaining({ handle: 'max' }),
      }),
    );
    expect(await (await member.request('/v1/reviews')).json()).toEqual([]);
    expect((await member.request(`/v1/reviews/${reviewId}`)).status).toBe(404);
    const shown = (await (await owner.request(`/v1/reviews/${reviewId}`)).json()) as Record<
      string,
      unknown
    >;
    expect(shown).toMatchObject({
      review_id: reviewId,
      effect: 'read',
      status: 'pending_review',
      account: 'owner@gmail.com',
    });
    expect(JSON.stringify(shown.content)).toContain('Dentist');
    expect((await member.json(`/v1/reviews/${reviewId}`, { approve: true })).status).toBe(404);
    const decided = await owner.json(`/v1/reviews/${reviewId}`, { approve: true });
    expect(await decided.json()).toEqual({ execution_id: reviewId, status: 'succeeded' });
    expect(await readAdmin({ from })).toMatchObject({
      status: 'succeeded',
      data: { records: [{ title: 'Dentist' }] },
    });
    expect((await owner.json(`/v1/reviews/${reviewId}`, { approve: true })).status).toBe(409);

    // Switched on later, on a live permission; refused, nothing is shared.
    const later = '2026-10-16T00:00:00Z';
    const second = (await readAdmin({ from: later })).request_id as string;
    expect((await approve(second)).status).toBe(201);
    const grant = `/v1/grants/${second}`;
    expect(await (await owner.request(grant)).json()).toMatchObject({ review_available: true });
    const patched = await owner.request(grant, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ review: true }),
    });
    expect(await patched.json()).toMatchObject({ review_available: false });
    const refused = (await readAdmin({ from: later })).review_id as string;
    expect((await owner.json(`/v1/reviews/${refused}`, { approve: false })).status).toBe(200);
    // Following the request says so; a new call would ask the owner again.
    const after = await readAdmin({ from: later, request_id: second });
    expect(after).toMatchObject({
      status: 'rejected',
      message: `${ADMIN.name} did not confirm this.`,
    });
    expect(JSON.stringify(after)).not.toContain('Dentist');

    // Max set his assistant to Ask me: he confirms first, then the owner checks.
    const [credential] = (await (await member.request('/v1/credentials')).json()) as {
      id: string;
    }[];
    const third = '2026-10-15T00:00:00Z';
    const both = (await readAdmin({ from: third })).request_id as string;
    expect((await approve(both, { guardrails: { before_release: true } })).status).toBe(201);
    const asks = await member.request(`/v1/grants/${both}/assistants/${credential!.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'ask' }),
    });
    expect(asks.status).toBe(200);
    const first = await readAdmin({ from: third });
    expect(first).toMatchObject({ status: 'pending_review', checked_by: 'you' });
    const passing = first.review_id as string;
    expect((await owner.request(`/v1/reviews/${passing}`)).status).toBe(404);
    const confirmed = await member.json(`/v1/reviews/${passing}`, { approve: true });
    expect(await confirmed.json()).toEqual({ execution_id: passing, status: 'pending_review' });
    const waiting = await readAdmin({ from: third });
    expect(waiting).toMatchObject({ status: 'pending_review', review_id: passing });
    expect(waiting).not.toHaveProperty('checked_by');
    expect((await member.json(`/v1/reviews/${passing}`, { approve: true })).status).toBe(404);
    expect((await owner.json(`/v1/reviews/${passing}`, { approve: true })).status).toBe(200);
    expect(await readAdmin({ from: third })).toMatchObject({ status: 'succeeded' });
    // Set on this permission, it was set on everything the owner shares of the kind (D187): back to Allowed.
    const back = await member.request(`/v1/grants/${both}/assistants/${credential!.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'allowed' }),
    });
    expect(back.status).toBe(200);
  });

  test('a held read of two events shows the owner each event as its own record', async () => {
    const range = { from: '2030-11-10T00:00:00Z', to: '2030-11-10T23:59:00Z' };
    // A permission given earlier covers the day; the owner now checks each result.
    const covered = await readAdmin(range);
    expect(covered).toMatchObject({ status: 'succeeded' });
    const grant = `/v1/grants/${covered.request_id as string}`;
    const checks = await owner.request(grant, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ review: true }),
    });
    expect(checks.status).toBe(200);
    const held = await readAdmin(range);
    expect(held).toMatchObject({ status: 'pending_review' });
    const reviewId = held.review_id as string;
    const shown = (await (await owner.request(`/v1/reviews/${reviewId}`)).json()) as {
      content: Record<string, unknown>;
    };
    // The records themselves, as the apps list them, not the read's output
    // (its range, its events field and the label) as one record.
    expect(Object.keys(shown.content).sort()).toEqual([
      'next_cursor',
      'records',
      'untrusted_content',
      'warning',
    ]);
    expect(shown.content.records).toMatchObject([
      { id: 'e1', title: 'Dentist' },
      { id: 'e2', title: 'Standup' },
    ]);
    expect(shown.content).toMatchObject({ untrusted_content: true, next_cursor: null });
    expect((await owner.json(`/v1/reviews/${reviewId}`, { approve: false })).status).toBe(200);
  });

  test('an attachment the owner checks waits for them, who can open it first, then its link works', async () => {
    const me = (await (await owner.request('/v1/me')).json()) as { id: string };
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    const mail = await harness.storage.system.connections.save({
      ownerId: idOf('user', me.id),
      connector: 'google',
      subject: 'g-mail',
      label: 'mail@gmail.com',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      accessToken: await vault.seal('ya29.mail', `access:${me.id}:google:g-mail`),
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const tool = async (name: string, args: Record<string, unknown>) =>
      (
        await rpc(token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })
      ).result!.structuredContent as Record<string, unknown>;
    const search = { target: 'admin', query_search: 'invoice' };
    const id = (await tool('read_email', search)).request_id as string;
    const approved = await owner.json(`/v1/requests/${id}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [mail.id],
      attachment_downloads: true,
    });
    expect(approved.status).toBe(201);
    const read = await tool('read_email', search);
    expect(read).toMatchObject({ status: 'succeeded' });
    // The owner switches on checking each result after the read was shared.
    const patched = await owner.request(`/v1/grants/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ review: true }),
    });
    expect(patched.status).toBe(200);
    const file = {
      execution_id: read.execution_id as string,
      record_index: 0,
      attachment_index: 0,
    };
    const held = await tool('get_attachment_download', file);
    expect(held).toMatchObject({ status: 'pending_review', stage: 'result_review' });
    expect(held).not.toHaveProperty('download_url');
    const reviewId = held.review_id as string;
    expect(await tool('get_attachment_download', file)).toMatchObject({
      status: 'pending_review',
      review_id: reviewId,
    });

    // The owner sees which file, and can open it; the holder cannot.
    expect(await (await owner.request(`/v1/reviews/${reviewId}`)).json()).toMatchObject({
      effect: 'read',
      attachment_download: true,
      account: 'mail@gmail.com',
      content: { records: [{ attachments: [{ filename: 'invoice.pdf' }] }] },
    });
    const preview = await owner.request(`/v1/reviews/${reviewId}/attachment`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-disposition')).toContain('invoice.pdf');
    expect(await preview.text()).toBe(INVOICE);
    expect((await member.request(`/v1/reviews/${reviewId}/attachment`)).status).toBe(404);
    const events = await harness.storage.system.audit.list({ subjectId: reviewId, limit: 10 });
    expect(events.map((e) => e.action)).toEqual([
      'execution.attachment_previewed',
      'execution.held',
    ]);

    expect(await (await owner.json(`/v1/reviews/${reviewId}`, { approve: true })).json()).toEqual({
      execution_id: reviewId,
      status: 'succeeded',
    });
    const ready = await tool('get_attachment_download', file);
    expect(ready).toMatchObject({ status: 'succeeded' });
    const [, fragment] = (ready.download_url as string).split('#');
    const [execution, linkToken] = fragment!.split('/');
    const downloaded = await app.request(`${BASE}/v1/attachment-download/${execution}`, {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: linkToken! }).toString(),
    });
    expect(await downloaded.text()).toBe(INVOICE);
    // A review that is not an attachment waiting has none to open.
    expect((await owner.request(`/v1/reviews/${reviewId}/attachment`)).status).toBe(409);
  });

  test('the owner previews what a request would read, and nothing is logged', async () => {
    // A request the earlier permission does not cover, as an assistant would ask.
    const idFor = async (browser: Browser) =>
      idOf('user', ((await (await browser.request('/v1/me')).json()) as { id: string }).id);
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId: await idFor(owner),
        holderId: await idFor(member),
        capability: 'calendar.events',
        terms: { scope: { from: '2026-11-01T00:00:00.000Z', to: null, titles: true } },
        termsKey: crypto.randomUUID(),
        purpose: 'Plan November',
        requestedBy: null,
        requestExpiresAt: new Date(Date.now() + 86_400_000),
        askedUntil: null,
      },
      new Date(),
    );
    const id = permission.id;
    const calendar = (
      (await (await owner.request('/v1/connections')).json()) as {
        id: string;
        connector_slug: string;
      }[]
    ).find((c) => c.connector_slug === 'google_calendar')!;
    const before = googleCalls;
    const response = await owner.json(`/v1/requests/${id}/preview?connection_id=${calendar.id}`, {
      bindings: { calendars: ['primary'] },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: 'results',
      count: 1,
      sample: [{ id: 'e1', title: 'Dentist' }],
      note: 'Your own results for this request, shown only to you.',
    });
    expect(googleCalls).toBeGreaterThan(before);
    // Never in the access log: the owner looked at their own data.
    expect(await harness.storage.system.accessLog.page({ permissionId: id, limit: 5 })).toEqual([]);
    expect(await (await member.request(`/v1/requests/${id}`)).json()).toMatchObject({
      status: 'pending',
    });
  });

  test('the owner previews a change as the event is now, and nothing changes (D261)', async () => {
    const idFor = async (browser: Browser) =>
      idOf('user', ((await (await browser.request('/v1/me')).json()) as { id: string }).id);
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId: await idFor(owner),
        holderId: await idFor(member),
        capability: 'calendar.update',
        terms: { inputs: { event_id: 'e1', delete: true } },
        termsKey: crypto.randomUUID(),
        purpose: 'Clear Tuesday',
        requestedBy: null,
        requestExpiresAt: new Date(Date.now() + 86_400_000),
        askedUntil: null,
      },
      new Date(),
    );
    const calendar = (
      (await (await owner.request('/v1/connections')).json()) as {
        id: string;
        connector_slug: string;
      }[]
    ).find((c) => c.connector_slug === 'google_calendar')!;
    const response = await owner.json(
      `/v1/requests/${permission.id}/preview?connection_id=${calendar.id}`,
      {},
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: 'results',
      count: 1,
      sample: [{ id: 'e1', title: 'Dentist' }],
      note: 'What this change would touch in your account, as it is now, shown only to you.',
    });
    expect(
      await harness.storage.system.accessLog.page({ permissionId: permission.id, limit: 5 }),
    ).toEqual([]);
  });
});

describe('disconnecting an assistant', () => {
  const dee = new Browser(() => app);
  /** Long enough for a token issued next to carry a later `iat` (whole seconds). */
  const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));
  const post = (token: string, body: unknown) =>
    app.request(MCP, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify(body),
    });
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const read = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read_calendar', arguments: { target: 'dee', from: '2026-10-20T00:00:00Z' } },
  };
  async function refresh(refreshToken: string): Promise<string> {
    const response = await app.request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CIMD_CLIENT,
        resource: MCP,
      }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { access_token: string }).access_token;
  }

  test('refuses its old tokens, explains the way back to a new one, and works once allowed', async () => {
    const page = await owner.json('/v1/admin/invites', {
      email: 'dee@example.com',
      role: 'member',
    });
    const link = await linkOf(page);
    await dee.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Dee',
      password: 'dee-password-123',
    });
    expect((await dee.signIn('dee@example.com', 'dee-password-123')).status).toBe(200);
    await dee.json('/v1/me', {});
    const before = await authorize(dee, CIMD_CLIENT, 'https://client.example/callback');
    expect((await rpc(before.access_token, list)).result).toHaveProperty('tools');
    const [assistant] = (await (await dee.request('/v1/credentials')).json()) as { id: string }[];

    await nextSecond();
    expect(
      (await dee.request(`/v1/credentials/${assistant!.id}`, { method: 'DELETE' })).status,
    ).toBe(204);
    // A token from before the disconnect is dead, so the host signs in again.
    const old = await post(before.access_token, list);
    expect(old.status).toBe(401);
    expect(old.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(JSON.stringify(await old.json())).toContain('disconnected');

    // One issued since connects, lists its tools, and every call says how to allow it again.
    await nextSecond();
    const since = await refresh(before.refresh_token);
    expect((await rpc(since, list)).result).toHaveProperty('tools');
    const refused = (await rpc(since, read)).result as {
      isError: boolean;
      structuredContent: Record<string, unknown>;
      content: { text: string }[];
    };
    const allowUrl = `${BASE}/app/connections/assistants/${assistant!.id}/allow`;
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: { status: 'failed', code: 'assistant_disconnected', allow_url: allowUrl },
    });
    expect(refused.content[0]!.text).toContain(allowUrl);

    // Its owner allows it again: the token issued since works, the old one stays dead.
    expect(
      await (await dee.json(`/v1/credentials/${assistant!.id}/allow`, {})).json(),
    ).toMatchObject({ id: assistant!.id, revoked_at: null });
    const works = (await rpc(since, read)).result as { structuredContent: Record<string, unknown> };
    expect(works.structuredContent).not.toMatchObject({ code: 'assistant_disconnected' });
    expect((await post(before.access_token, list)).status).toBe(401);
  });
});

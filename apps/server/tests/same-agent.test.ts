/**
 * One agent that registers again is still one agent (D239): an agent that
 * uses dynamic client registration gets a new OAuth client each time it is
 * added again. Allowing the new one makes it take the earlier one's place:
 * listed once, with the earlier one's settings, under the same `agent_id`,
 * the earlier one's tokens refused and its links still leading to it.
 * Different agents, and the same agent of another person, stay apart.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring } from '@embassys/core';
import { people } from '@embassys/people';
import { idOf, type RegisteredClient } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { agentKey } from '../src/credentials.ts';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const MCP = `${BASE}/mcp`;
const ISSUER = `${BASE}/api/auth`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let ownerId: string;
const owner = new Browser(() => app);
const noor = new Browser(() => app);

interface Listed {
  id: string;
  name: string;
  client_id: string;
  agent_id: string;
  agent_maker: { kind: string; name: string | null; domain: string | null } | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

const APP_CALLBACK = 'cursor://anysphere.cursor-retrieval/oauth/callback';
/** Two installs of an app that names itself by metadata documents, with a scheme of its own. */
const APP_CLIENTS = ['https://app.example/one.json', 'https://app.example/two.json'];

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (APP_CLIENTS.includes(url.href))
    return Response.json({
      client_id: url.href,
      client_name: 'Cursor',
      redirect_uris: [APP_CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  return new Response('unexpected', { status: 599 });
}

/** Registers a client as an agent does with dynamic registration; its client ID. */
async function register(name: string, redirectUri: string): Promise<string> {
  const registered = await app.request(`${ISSUER}/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(registered.status).toBe(201);
  return ((await registered.json()) as { client_id: string }).client_id;
}

/** The person allows the client on the consent page; its access token. */
async function signIn(browser: Browser, clientId: string, redirectUri: string): Promise<string> {
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: MCP,
  });
  const consent = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  expect(consent.pathname).toContain('consent');
  const decided = (await (
    await browser.json('/api/auth/oauth2/consent', {
      accept: true,
      oauth_query: consent.search.slice(1),
    })
  ).json()) as { url: string };
  const issued = await app.request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: new URL(decided.url).searchParams.get('code')!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP,
    }),
  });
  return ((await issued.json()) as { access_token: string }).access_token;
}

/** An MCP `tools/list` with this token: its HTTP status. */
async function mcpStatus(token: string): Promise<number> {
  const response = await app.request(MCP, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  await response.body?.cancel();
  return response.status;
}

const listed = async (browser: Browser = owner) =>
  (await (await browser.request('/v1/credentials')).json()) as Listed[];

/** Waits for the next whole second: a token's `iat` has no finer time. */
const nextSecond = () =>
  new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000) + 5));

/** The agent's setting on the owner's Google calendar. */
async function calendarSetting(credential: string) {
  const response = await owner.request(`/v1/credentials/${credential}/data-access`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { own: { connection_id: string; state: string }[] };
  return body.own[0]!;
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
  }));
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  expect(
    (
      await owner.json('/v1/admin/connectors/google', {
        clientId: 'test.apps.googleusercontent.com',
        clientSecret: 'google-secret',
      })
    ).status,
  ).toBe(200);
  // A Google calendar of the owner's, for an agent to be set on.
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  await harness.storage.system.connections.save({
    ownerId: idOf('user', ownerId),
    connector: 'google',
    subject: 'g-1',
    label: people.kai.email,
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    accessToken: await vault.seal('ya29.test', `access:${ownerId}:google:g-1`),
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: people.noor.email, role: 'member' }),
  );
  await noor.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: people.noor.name,
    password: 'noor-password-123',
  });
  expect((await noor.signIn(people.noor.email, 'noor-password-123')).status).toBe(200);
});
afterAll(() => harness.close());

describe('which agent a client is (D239)', () => {
  const client = (fields: Partial<RegisteredClient>): RegisteredClient => ({
    clientId: crypto.randomUUID(),
    name: 'Claude',
    softwareId: null,
    redirectUris: [CLAUDE_CALLBACK],
    ...fields,
  });
  const key = (c: RegisteredClient) => agentKey(c.clientId, c);

  test('is the same across registrations of one agent', () => {
    expect(key(client({}))).toBe(key(client({ name: '  claude ' })));
    expect(key(client({ redirectUris: [`${CLAUDE_CALLBACK}?x=1`] }))).toBe(key(client({})));
    // An app on one's own computer picks a free port, on any loopback host.
    const code = (uri: string) => client({ name: 'Claude Code (embassy)', redirectUris: [uri] });
    expect(key(code('http://localhost:53682/callback'))).toBe(
      key(code('http://127.0.0.1:61000/callback')),
    );
    // A `software_id` names the agent whatever it calls itself, and its version is not read.
    expect(key(client({ softwareId: 'agent-app', name: 'Agent 1.2' }))).toBe(
      key(client({ softwareId: 'agent-app', name: 'Agent 1.3' })),
    );
  });

  test('differs for different agents, and for one that only claims another’s name', () => {
    expect(key(client({}))).not.toBe(
      key(client({ name: 'ChatGPT', redirectUris: [CHATGPT_CALLBACK] })),
    );
    expect(key(client({}))).not.toBe(
      key(client({ redirectUris: ['https://elsewhere.example/callback'] })),
    );
    expect(key(client({ name: 'Cursor', redirectUris: ['http://localhost:1/cb'] }))).not.toBe(
      key(client({ name: 'Claude Code', redirectUris: ['http://localhost:1/cb'] })),
    );
    expect(key(client({ softwareId: 'agent-app' }))).not.toBe(
      key(client({ softwareId: 'agent-app', redirectUris: ['https://elsewhere.example/cb'] })),
    );
    // Nothing to tell it by: only itself.
    const bare = client({ name: null, redirectUris: [] });
    expect(key(bare)).not.toBe(key({ ...bare, clientId: 'other' }));
    expect(agentKey('gone', undefined)).not.toBe(agentKey('gone too', undefined));
  });
});

describe('an agent added again (D239)', () => {
  let first: Listed;
  let firstToken: string;

  test('is listed once, as its new registration, with its settings carried over', async () => {
    const firstClient = await register('Claude', CLAUDE_CALLBACK);
    firstToken = await signIn(owner, firstClient, CLAUDE_CALLBACK);
    expect(await mcpStatus(firstToken)).toBe(200);
    first = (await listed())[0]!;
    expect(first).toMatchObject({ name: 'Claude', client_id: firstClient, revoked_at: null });
    expect(first.agent_id).toMatch(/^[0-9a-f-]{36}$/);
    const calendar = await calendarSetting(first.id);
    const set = await owner.request(
      `/v1/credentials/${first.id}/data-access/own/${calendar.connection_id}/calendar`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'ask' }),
      },
    );
    expect(set.status, await set.clone().text()).toBe(200);

    // The person removes the connector in Claude and adds it again.
    await nextSecond();
    const secondClient = await register('Claude', CLAUDE_CALLBACK);
    const secondToken = await signIn(owner, secondClient, CLAUDE_CALLBACK);
    const after = await listed();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      name: 'Claude',
      client_id: secondClient,
      agent_id: first.agent_id,
      revoked_at: null,
      created_at: first.created_at,
    });
    expect(after[0]!.id).not.toBe(first.id);
    expect(await calendarSetting(after[0]!.id)).toMatchObject({ state: 'ask' });
    expect(await mcpStatus(secondToken)).toBe(200);
    expect(await listed()).toEqual(
      (await (await owner.request('/v1/credentials?include_revoked=false')).json()) as Listed[],
    );
  });

  test('the earlier registration’s tokens are refused, and its links lead to the agent', async () => {
    expect(await mcpStatus(firstToken)).toBe(401);
    const [now] = await listed();
    // Its id in an older answer (Activity, a request) still opens the agent.
    expect(await calendarSetting(first.id)).toMatchObject({ state: 'ask' });
    const allowed = await owner.json(`/v1/credentials/${first.id}/allow`, {});
    expect(await allowed.json()).toMatchObject({ id: now!.id, agent_id: first.agent_id });
    // Allowing the agent does not bring the replaced registration back.
    expect(await mcpStatus(firstToken)).toBe(401);
  });

  test('different agents, and the same agent of another person, stay apart', async () => {
    const [claude] = await listed();
    const chatgpt = await register('ChatGPT', CHATGPT_CALLBACK);
    await signIn(owner, chatgpt, CHATGPT_CALLBACK);
    const code = await register('Claude Code (embassy)', 'http://localhost:53682/callback');
    await signIn(owner, code, 'http://localhost:53682/callback');
    const noorsClaude = await register('Claude', CLAUDE_CALLBACK);
    await signIn(noor, noorsClaude, CLAUDE_CALLBACK);

    const mine = await listed();
    expect(mine.map((a) => a.name).sort()).toEqual(['ChatGPT', 'Claude', 'Claude Code (embassy)']);
    expect(new Set(mine.map((a) => a.agent_id)).size).toBe(3);
    expect(mine.find((a) => a.name === 'Claude')).toMatchObject({
      id: claude!.id,
      revoked_at: null,
    });
    expect(await listed(noor)).toEqual([
      expect.objectContaining({ name: 'Claude', client_id: noorsClaude, revoked_at: null }),
    ]);
  });

  test('an install on another computer keeps the earlier one working, as one agent', async () => {
    const callback = (port: number) => `http://127.0.0.1:${port}/callback`;
    const laptop = await register('Codex CLI', callback(1455));
    const laptopToken = await signIn(owner, laptop, callback(1455));
    const [first] = (await listed()).filter((a) => a.name === 'Codex CLI');
    const calendar = await calendarSetting(first!.id);
    const setTo = (credential: string, state: string) =>
      owner.request(
        `/v1/credentials/${credential}/data-access/own/${calendar.connection_id}/calendar`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state }),
        },
      );
    expect((await setTo(first!.id, 'blocked')).status).toBe(200);

    await nextSecond();
    const desktop = await register('Codex CLI', callback(1456));
    const desktopToken = await signIn(owner, desktop, callback(1456));
    const rows = (await listed()).filter((a) => a.name === 'Codex CLI');
    expect(rows).toEqual([
      expect.objectContaining({ client_id: desktop, agent_id: first!.agent_id, revoked_at: null }),
    ]);
    // Both installs keep working, and the new one has the agent's settings.
    expect(await mcpStatus(laptopToken)).toBe(200);
    expect(await mcpStatus(desktopToken)).toBe(200);
    expect(await calendarSetting(rows[0]!.id)).toMatchObject({ state: 'blocked' });
    // A change to the agent reaches every install.
    expect((await setTo(rows[0]!.id, 'ask')).status).toBe(200);
    const mine = harness.storage.as(idOf('user', ownerId)).permissions;
    for (const clientId of [laptop, desktop]) {
      const own = (await mine.toolSettings(clientId)).filter((s) => s.clientId === clientId);
      expect(own.length).toBeGreaterThan(0);
      expect(own.every((s) => s.state === 'ask')).toBe(true);
    }
    // Disconnecting stops both; allowing it again lets both back in.
    await nextSecond();
    expect(
      (await owner.request(`/v1/credentials/${rows[0]!.id}`, { method: 'DELETE' })).status,
    ).toBe(204);
    expect(await mcpStatus(laptopToken)).toBe(401);
    expect(await mcpStatus(desktopToken)).toBe(401);
    expect((await owner.json(`/v1/credentials/${first!.id}/allow`, {})).status).toBe(200);
    const cutoffs = await harness.storage.as(idOf('user', ownerId)).assistantCredentials.list();
    for (const clientId of [laptop, desktop])
      expect(cutoffs.find((c) => c.clientId === clientId)?.revokedAt).toBeNull();
  });

  test('an app with a scheme of its own is local too: both installs keep working', async () => {
    const [first, second] = APP_CLIENTS as [string, string];
    const firstToken = await signIn(owner, first, APP_CALLBACK);
    await nextSecond();
    const secondToken = await signIn(owner, second, APP_CALLBACK);
    expect((await listed()).filter((a) => a.name === 'Cursor')).toEqual([
      expect.objectContaining({ client_id: second, revoked_at: null }),
    ]);
    expect(await mcpStatus(firstToken)).toBe(200);
    expect(await mcpStatus(secondToken)).toBe(200);
  });

  test('disconnecting the agent stops every registration of it', async () => {
    const [stale, fresh] = [
      await register('Claude Code (embassy)', 'http://localhost:40000/callback'),
      await register('Claude Code (embassy)', 'http://localhost:40001/callback'),
    ];
    // Two registrations let in before D239, both still working.
    await harness.storage.accounts.addConsent(idOf('user', ownerId), stale, new Date());
    await harness.storage.accounts.addConsent(idOf('user', ownerId), fresh, new Date());
    const code = (await listed()).filter((a) => a.name === 'Claude Code (embassy)');
    expect(code).toHaveLength(1);
    expect(code[0]!.client_id).toBe(fresh);
    expect(
      (await owner.request(`/v1/credentials/${code[0]!.id}`, { method: 'DELETE' })).status,
    ).toBe(204);
    const cutoffs = await harness.storage.as(idOf('user', ownerId)).assistantCredentials.list();
    for (const clientId of [stale, fresh])
      expect(cutoffs.find((c) => c.clientId === clientId)?.revokedAt).toBeInstanceOf(Date);
  });

  test('once every registration is disconnected, it is listed as the one disconnected last', async () => {
    const me = idOf('user', ownerId);
    const [replaced, latest] = [
      await register('Agent of a second', 'https://second.example/callback'),
      await register('Agent of a second', 'https://second.example/callback'),
    ];
    // Let in within one second: their consents tie on time.
    const at = new Date(Math.floor(Date.now() / 1000) * 1000);
    await harness.storage.accounts.addConsent(me, latest, at);
    await harness.storage.accounts.addConsent(me, replaced, at);
    const cutoffs = harness.storage.as(me).assistantCredentials;
    await cutoffs.revoke(replaced, new Date(at.getTime() + 100));
    await cutoffs.revoke(latest, new Date(at.getTime() + 200));
    expect((await listed()).filter((a) => a.name === 'Agent of a second')).toEqual([
      expect.objectContaining({ client_id: latest }),
    ]);
  });
});

describe('who makes your own agent (D257)', () => {
  test('a registered agent is named by where its sign-in goes back to, never by its name', async () => {
    const museCallback = 'https://agent.meta.ai/api/hatch/oauth/callback';
    const muse = await register('Muse', museCallback);
    await signIn(owner, muse, museCallback);
    const claimed = 'https://agents.example/callback';
    const impostor = await register('ChatGPT', claimed);
    await signIn(owner, impostor, claimed);
    const rows = await listed();
    expect(rows.find((c) => c.client_id === muse)?.agent_maker).toEqual({
      kind: 'company',
      name: 'Meta',
      domain: 'agent.meta.ai',
    });
    expect(rows.find((c) => c.client_id === impostor)?.agent_maker).toEqual({
      kind: 'company',
      name: null,
      domain: 'agents.example',
    });
  });
});

/**
 * What one company's assistants are offered (D251): a tool the deployment
 * hides from a company (`mcp.hiddenFrom`) is kept from the assistants that
 * company makes, told by where they are sent after sign-in as the request
 * page tells them (D142), and the card names its domain to OpenAI's only.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const MCP = `${BASE}/mcp`;
const ISSUER = `${BASE}/api/auth`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);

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

/** The owner allows the client on the consent page; its access token. */
async function signIn(clientId: string, redirectUri: string): Promise<string> {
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
    (await owner.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  const decided = (await (
    await owner.json('/api/auth/oauth2/consent', {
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

/** One MCP request with this token: its result. */
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await app.request(MCP, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = text.split('\n').findLast((line) => line.startsWith('data: '));
  return (JSON.parse(data ? data.slice(6) : text) as { result: Record<string, unknown> }).result;
}

const toolNames = async (token: string) =>
  ((await rpc(token, 'tools/list')).tools as { name: string }[]).map((t) => t.name);

/** The card's `_meta.ui`, as this token's assistant reads it at the address its tools name. */
async function cardUi(token: string): Promise<Record<string, unknown>> {
  const { tools } = (await rpc(token, 'tools/list')) as {
    tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
  };
  const uri = tools.find((t) => t._meta?.ui?.resourceUri)!._meta!.ui!.resourceUri!;
  const { contents } = (await rpc(token, 'resources/read', { uri })) as {
    contents: { _meta: { ui: Record<string, unknown> } }[];
  };
  return contents[0]!._meta.ui;
}

/** The cards this token's assistant finds in `resources/list`. */
async function cardsListed(token: string): Promise<string[]> {
  const { resources } = (await rpc(token, 'resources/list')) as { resources: { uri: string }[] };
  return resources.map((r) => r.uri).filter((uri) => uri.startsWith('ui://'));
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: async () => new Response('unexpected', { status: 599 }) },
    mcp: { hiddenFrom: { OpenAI: ['read_location'] } },
  }));
  await setUp(owner);
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
});
afterAll(() => harness.close());

describe("what one company's assistants are offered (D251)", () => {
  test('ChatGPT is not offered a tool hidden from OpenAI, and its card names its domain', async () => {
    const token = await signIn(await register('ChatGPT', CHATGPT_CALLBACK), CHATGPT_CALLBACK);
    const names = await toolNames(token);
    expect(names).not.toContain('read_location');
    expect(names).toContain('read_calendar');
    expect(await cardUi(token)).toMatchObject({ domain: BASE });
    // Its card is listed, as before (D290).
    expect(await cardsListed(token)).toHaveLength(1);
  });

  test('Claude gets every tool, and a card with no domain', async () => {
    const token = await signIn(await register('Claude', CLAUDE_CALLBACK), CLAUDE_CALLBACK);
    expect(await toolNames(token)).toContain('read_location');
    expect(await cardUi(token)).not.toHaveProperty('domain');
    // Read at the address its tools name, and not listed (D290).
    expect(await cardsListed(token)).toEqual([]);
  });

  test('a client that calls itself ChatGPT but is sent elsewhere gets every tool', async () => {
    const callback = 'https://agents.example/callback';
    const token = await signIn(await register('ChatGPT', callback), callback);
    expect(await toolNames(token)).toContain('read_location');
  });
});

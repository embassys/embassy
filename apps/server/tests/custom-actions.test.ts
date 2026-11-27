/**
 * Custom connectors served from the settings store (D208): a published
 * version loads when the server is built, its developer's assistant finds and
 * runs its actions with find_actions, get_action and run_action, and nobody
 * else sees a private one, until it is approved. Official ones are tools of
 * their own; the switch decides what is served at all.
 */
import { apiToJson, importApi, parseConnectorFile, sha256 } from '@embassys/connector-manifest';
import { Keyring } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import {
  CustomConnectorStore,
  type CustomEntry,
  type CustomTier,
} from '../src/custom-connectors.ts';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { SETTINGS_KEY } from '../src/settings.ts';
import { assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const API = 'https://api.keyed.example/v1';
const KEY = 'ky_0123456789abcdef';
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const ID = '@acme/keyed';

const document = {
  openapi: '3.1.0',
  servers: [{ url: API }],
  paths: {
    '/me': { get: { operationId: 'me' } },
    '/zones': {
      get: {
        operationId: 'zones',
        parameters: [{ name: 'name', in: 'query', schema: { type: 'string' } }],
      },
    },
  },
};

const fileText = (version: string, sha: string) => `
manifest: embassy.connector/1
name: '${ID}'
version: ${version}
title: Keyed
apis:
  keyed: { openapi: keyed.json, sha256: ${sha}, operations: [me, zones] }
auth:
  type: api_key
  label: Keyed API token
  send: { in: header, name: X-Api-Key, value: key }
  identify: { call: keyed.me, subject: response.id, label: response.email }
tools:
  - name: list_zones
    title: List zones
    description: Lists the zones on the account whose name contains the text.
    effect: read
    call: keyed.zones
    input:
      name: { type: string, maxLength: 100, description: Text in the zone's name }
    with: { name: input.name }
    items: response.zones
    output:
      record: { id: { type: string, maxLength: 64 }, name: { type: string, maxLength: 253 } }
      map: { id: item.id, name: item.name }
    release: ['true']
`;

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.origin === 'https://api.keyed.example') {
    if (request.headers.get('x-api-key') !== KEY)
      return Response.json({ error: 'bad key' }, { status: 401 });
    if (url.pathname === '/v1/me')
      return Response.json({ id: 'acct-1', email: 'ops@acme.example' });
    if (url.pathname === '/v1/zones')
      return Response.json({
        zones: [{ id: 'z1', name: `${url.searchParams.get('name')}.example` }],
      });
  }
  return new Response('unexpected', { status: 599 });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let store: CustomConnectorStore;
const developer = new Browser(() => app);
let other: Browser;

/** Puts a published version in the store and the row's revision, as publishing will (M4). */
async function publish(tier: CustomTier, ownerId: string, version = '1.0.0') {
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  const text = fileText(version, await sha256(bytes));
  const parsed = parseConnectorFile(text);
  const imported = await importApi('keyed', parsed.file!.apis.keyed!, bytes);
  const hash = await store.putVersion(ID, {
    file: text,
    apis: { keyed: apiToJson(imported.api!) },
  });
  const now = new Date().toISOString();
  await store.change((index) => {
    const entry: CustomEntry = index.connectors[ID] ?? {
      id: ID,
      ownerId,
      title: 'Keyed',
      tier,
      live: null,
      versions: [],
      suspended: null,
      testers: [],
      client: null,
      createdAt: now,
      updatedAt: now,
    };
    entry.tier = tier;
    entry.live = version;
    if (!entry.versions.some((v) => v.version === version))
      entry.versions.push({ version, hash, publishedAt: now, review: 'none', notes: null });
    index.connectors[ID] = entry;
  });
  await bump();
}

/** Sets the switch and a new revision in the settings row, so the server is built again. */
async function bump(mode: 'off' | 'approved' | 'on' = 'on') {
  const raw = (await harness.storage.system.settings.get(SETTINGS_KEY))!;
  const row = JSON.parse(raw) as Record<string, unknown>;
  if (mode === 'off') delete row.customConnectors;
  else row.customConnectors = mode;
  row.customRevision = crypto.randomUUID();
  await harness.storage.system.settings.put(SETTINGS_KEY, JSON.stringify(row));
}

async function idOf(browser: Browser): Promise<string> {
  return ((await (await browser.request('/v1/me')).json()) as { id: string }).id;
}

async function join(email: string): Promise<Browser> {
  const page = await developer.json('/v1/admin/invites', { email, role: 'member' });
  const link = await linkOf(page);
  const browser = new Browser(() => app);
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Bo',
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  return browser;
}

/** The names of the tools an assistant is offered. */
async function toolNames(token: string): Promise<string[]> {
  const response = await app.request('https://embassy.example/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const text = await response.text();
  const line = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .at(-1);
  return (
    JSON.parse(line ? line.slice(6) : text) as { result: { tools: { name: string }[] } }
  ).result.tools.map((t) => t.name);
}

let devToken: string;
let otherToken: string;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(developer);
  other = await join('bo@example.com');
  const keyring = await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings });
  store = new CustomConnectorStore(harness.storage.system.settings, keyring.vault);
  devToken = await assistantToken(() => app, developer, CLIENT, CALLBACK);
  otherToken = await assistantToken(() => app, other, CLIENT, CALLBACK);
});
afterAll(() => harness.close());

describe('custom actions', () => {
  test('with the switch off, nothing is served and no action tools are offered', async () => {
    await publish('private', await idOf(developer));
    await bump('off');
    expect(await toolNames(devToken)).not.toContain('find_actions');
    // Not served, it is not there to connect.
    expect((await developer.json('/v1/connections/key', { connector: ID, key: KEY })).status).toBe(
      422,
    );
  });

  test('a private connector: its developer connects it and their assistant finds, reads and runs it', async () => {
    await bump('on');
    const tools = await toolNames(devToken);
    expect(tools).toEqual(expect.arrayContaining(['find_actions', 'get_action', 'run_action']));
    expect(tools).not.toContain('acme_keyed_list_zones');

    const before = await toolCall(() => app, devToken, 'find_actions', { query: 'zones' });
    expect(before).toMatchObject({
      actions: [
        { action: `${ID}.list_zones`, tier: 'private', version: '1.0.0', connect_needed: true },
      ],
    });
    expect((before.actions as { connect_url: string }[])[0]!.connect_url).toContain(
      '/app/developers/connectors/',
    );

    expect((await developer.json('/v1/connections/key', { connector: ID, key: KEY })).status).toBe(
      200,
    );
    const found = await toolCall(() => app, devToken, 'find_actions', { query: 'keyed zones' });
    expect(found).toMatchObject({
      actions: [{ action: `${ID}.list_zones`, connect_needed: false }],
    });

    const got = await toolCall(() => app, devToken, 'get_action', { action: `${ID}.list_zones` });
    expect(got).toMatchObject({
      action: `${ID}.list_zones`,
      version: '1.0.0',
      effect: 'read',
      input_schema: { type: 'object', properties: { name: { type: 'string', maxLength: 100 } } },
    });

    const ran = await toolCall(() => app, devToken, 'run_action', {
      action: `${ID}.list_zones`,
      version: '1.0.0',
      input: { name: 'shop' },
    });
    expect(JSON.stringify(ran)).toContain('shop.example');
  });

  test('run_action checks the inputs and the version, and takes no target', async () => {
    const bad = await toolCall(() => app, devToken, 'run_action', {
      action: `${ID}.list_zones`,
      input: { name: 'x'.repeat(101) },
    });
    expect(bad).toMatchObject({ error: 'invalid_input' });
    const stale = await toolCall(() => app, devToken, 'run_action', {
      action: `${ID}.list_zones`,
      version: '0.9.0',
      input: { name: 'shop' },
    });
    expect(stale).toMatchObject({ status: 'action_changed', version: '1.0.0' });
    const targeted = await toolCall(() => app, devToken, 'run_action', {
      action: `${ID}.list_zones`,
      input: { name: 'shop', target: 'bo@example.com' },
    });
    expect(targeted).toMatchObject({ error: 'invalid_input' });
  });

  test('nobody else finds, reads, runs or connects a private connector', async () => {
    // Nor is it in the apps' catalog of what to connect.
    expect(await (await other.request('/v1/connectors')).text()).not.toContain('keyed');
    expect(await toolCall(() => app, otherToken, 'find_actions', { query: 'zones' })).toEqual({
      actions: [],
    });
    expect(
      await toolCall(() => app, otherToken, 'get_action', { action: `${ID}.list_zones` }),
    ).toMatchObject({
      error: 'action_not_found',
    });
    expect(
      await toolCall(() => app, otherToken, 'run_action', {
        action: `${ID}.list_zones`,
        input: { name: 'shop' },
      }),
    ).toMatchObject({ error: 'action_not_found' });
    expect((await other.json('/v1/connections/key', { connector: ID, key: KEY })).status).toBe(404);
  });

  test('approved, everyone finds it and connects their own account', async () => {
    await publish('approved', await idOf(developer));
    const found = await toolCall(() => app, otherToken, 'find_actions', { query: 'zones' });
    expect(found).toMatchObject({
      actions: [{ action: `${ID}.list_zones`, tier: 'approved', connect_needed: true }],
    });
    expect((await other.json('/v1/connections/key', { connector: ID, key: KEY })).status).toBe(200);
    const ran = await toolCall(() => app, otherToken, 'run_action', {
      action: `${ID}.list_zones`,
      input: { name: 'bo' },
    });
    expect(JSON.stringify(ran)).toContain('bo.example');
  });

  test('with the switch at approved only, a private one is not served, an approved one is', async () => {
    await publish('private', await idOf(developer));
    await bump('approved');
    expect(await toolCall(() => app, devToken, 'find_actions', { query: 'zones' })).toEqual({
      actions: [],
    });
    await publish('approved', await idOf(developer));
    await bump('approved');
    expect(await toolCall(() => app, devToken, 'find_actions', { query: 'zones' })).toMatchObject({
      actions: [{ action: `${ID}.list_zones` }],
    });
  });

  test('official, it is a tool of its own and not among the actions found', async () => {
    await publish('official', await idOf(developer));
    const tools = await toolNames(devToken);
    expect(tools).toContain('acme_keyed_list_zones');
    expect(await toolCall(() => app, devToken, 'find_actions', { query: 'zones' })).toEqual({
      actions: [],
    });
    const ran = await toolCall(() => app, devToken, 'acme_keyed_list_zones', { name: 'tool' });
    expect(JSON.stringify(ran)).toContain('tool.example');
  });

  test('a custom connector’s calls reach only public addresses', async () => {
    const internal = { ...document, servers: [{ url: 'https://169.254.169.254/latest' }] };
    const bytes = new TextEncoder().encode(JSON.stringify(internal));
    const text = fileText('2.0.0', await sha256(bytes));
    const parsed = parseConnectorFile(text);
    const imported = await importApi('keyed', parsed.file!.apis.keyed!, bytes);
    const hash = await store.putVersion(ID, {
      file: text,
      apis: { keyed: apiToJson(imported.api!) },
    });
    await store.change((index) => {
      const entry = index.connectors[ID]!;
      entry.versions.push({
        version: '2.0.0',
        hash,
        publishedAt: new Date().toISOString(),
        review: 'none',
        notes: null,
      });
      entry.live = '2.0.0';
    });
    await bump('on');
    const ran = await toolCall(() => app, devToken, 'acme_keyed_list_zones', { name: 'x' });
    expect(JSON.stringify(ran)).toContain('provider_configuration_error');
  });
  test('a run that waits for its developer’s approval names the connector, and its contract is theirs alone', async () => {
    const own = (value: boolean) =>
      developer.request('/v1/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ require_own_agent_approval: value }),
      });
    await publish('private', await idOf(developer));
    // Its earlier runs left a permission; ended, the next run asks again.
    const grants = (await (await developer.request('/v1/grants?role=owner')).json()) as {
      id: string;
      template_ref: string;
    }[];
    for (const grant of grants.filter((g) => g.template_ref.startsWith(ID)))
      expect((await developer.json(`/v1/grants/${grant.id}/revoke`, {})).status).toBe(200);
    expect((await own(true)).status).toBe(200);
    const waiting = await toolCall(() => app, devToken, 'run_action', {
      action: `${ID}.list_zones`,
      version: '1.0.0',
      input: { name: 'shop' },
    });
    expect(waiting).toMatchObject({ status: 'waiting' });
    const request = (await (
      await developer.request(`/v1/requests/${waiting.request_id as string}`)
    ).json()) as Record<string, string>;
    // It was `unknown_@acme/keyed`, with no contract, so no app could draw or approve it.
    expect(request).toMatchObject({
      template_ref: `${ID}.list_zones@1`,
      template_name: 'List zones',
      connector_display_name: 'Keyed',
    });
    const accounts = (await (await developer.request('/v1/connections')).json()) as {
      connector_slug: string;
    }[];
    expect(accounts.map((a) => a.connector_slug)).toContain(request.connector_slug);
    const ref = encodeURIComponent(request.template_ref!);
    const template = await developer.request(`/v1/templates/${ref}`);
    expect(template.status).toBe(200);
    expect(await template.json()).toMatchObject({
      slug: `${ID}.list_zones`,
      version: 1,
      name: 'List zones',
      effect: 'read',
    });
    // Nobody else is given a private connector's contract, and the public catalog has none.
    expect((await other.request(`/v1/templates/${ref}`)).status).toBe(404);
    expect(await (await app.request('https://embassy.example/v1/catalog')).text()).not.toContain(
      'keyed',
    );
    expect(
      (await developer.json(`/v1/requests/${waiting.request_id as string}/deny`, {})).status,
    ).toBeLessThan(300);
    expect((await own(false)).status).toBe(200);
  });
});

/**
 * A connector compiled from a connector file whose accounts sign in with an
 * API key (D210): the owner connects with a key typed into the server's own
 * route, it is sealed, and an assistant's call carries it where the file says.
 */
import { defineConnectorPlugin, type AnyConnectorPlugin } from '@embassys/connector-sdk';
import {
  compileConnector,
  importApi,
  parseConnectorFile,
  sha256,
} from '@embassys/connector-manifest';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, defaultConnectors, embassyOptionsFromEnv } from '../src/index.ts';
import { allowReads, assistantToken, Browser, SECRET, setUp, toolCall } from './helpers.ts';

const API = 'https://api.keyed.example/v1';
const KEY = 'ky_0123456789abcdef';
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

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

async function keyedPlugin(): Promise<AnyConnectorPlugin> {
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  const parsed = parseConnectorFile(`
manifest: embassy.connector/1
name: '@acme/keyed'
version: 1.0.0
title: Keyed
apis:
  keyed: { openapi: keyed.json, sha256: ${await sha256(bytes)}, operations: [me, zones] }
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
`);
  if (!parsed.file) throw new Error(JSON.stringify(parsed.problems));
  const imported = await importApi('keyed', parsed.file.apis.keyed!, bytes);
  if (!imported.api) throw new Error(JSON.stringify(imported.problems));
  const compiled = compileConnector(parsed.file, { keyed: imported.api });
  if (!compiled.connector) throw new Error(JSON.stringify(compiled.problems));
  return defineConnectorPlugin({ connector: compiled.connector.definition }) as AnyConnectorPlugin;
}

/** What reached the provider. */
const seen: Request[] = [];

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
    seen.push(request.clone());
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
const owner = new Browser(() => app);

beforeAll(async () => {
  harness = await testStorage();
  const connectors = [...defaultConnectors(), await keyedPlugin()];
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }, { connectors }),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    connectors,
  }));
  await setUp(owner);
});
afterAll(() => harness.close());

describe('an account connected with an API key', () => {
  test('a key the provider refuses connects nothing', async () => {
    const refused = await owner.json('/v1/connections/key', {
      connector: '@acme/keyed',
      key: 'wrong-key',
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ reason: 'reconnect_required' });
  });

  test('connects with a key the provider accepts, sealed and never shown', async () => {
    const connected = await owner.json('/v1/connections/key', {
      connector: '@acme/keyed',
      key: KEY,
    });
    expect(connected.status).toBe(200);
    expect(await connected.json()).toMatchObject({ label: 'ops@acme.example' });
    await allowReads(owner);
    const listed = await (await owner.request('/v1/connections')).text();
    expect(listed).toContain('ops@acme.example');
    expect(listed).not.toContain(KEY);
  });

  test('an assistant’s call carries the key where the file says, never as a bearer token', async () => {
    const token = await assistantToken(() => app, owner, CLIENT, CALLBACK);
    seen.length = 0;
    const result = await toolCall(() => app, token, 'acme_keyed_list_zones', { name: 'shop' });
    expect(JSON.stringify(result)).toContain('shop.example');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get('x-api-key')).toBe(KEY);
    expect(seen[0]!.headers.get('authorization')).toBeNull();
  });

  test('an unknown connector, or one without keys, is refused', async () => {
    expect(
      (await owner.json('/v1/connections/key', { connector: 'google', key: KEY })).status,
    ).toBe(422);
    expect(
      (await owner.json('/v1/connections/key', { connector: '@nobody/none', key: KEY })).status,
    ).toBe(422);
  });
});

/**
 * Accounts connected with an API key (D210): the key its owner typed is
 * checked with the provider, sealed and kept as an access token that never
 * expires, and every call carries it where its connector says, never as a
 * bearer token unless it says so.
 */
import {
  type ApiKeyConnectorAuth,
  ConnectorError,
  ConnectorRegistry,
  defineCapability,
  defineConnector,
  type Fetch,
} from '@embassys/connector-sdk';
import { idOf, type Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { Access, Connections, Vault } from '../src/index.ts';
import { own } from './grants.ts';

const API = 'https://api.keyed.example';
const KEY = 'sk_live_0123456789';

const zones = defineCapability({
  id: 'keyed.zones',
  toolName: 'keyed_zones',
  kind: 'document',
  effect: 'read',
  title: 'Zones',
  description: 'Lists zones',
  input: z.object({}),
  output: z.object({ count: z.number() }),
  approval: { rule: { match: 'exact' }, asks: 'wants your zones', purpose: 'See your zones' },
  async run(context) {
    // A header of its own the connector sends never replaces the key.
    return context.http.json(`${API}/zones`, {
      headers: { 'x-api-key': 'not the key', 'x-trace': 't1' },
      schema: z.object({ count: z.number() }),
    });
  },
});

function keyed(placement: { in: 'header' | 'query'; name: string }) {
  return defineConnector<Record<string, never>, ApiKeyConnectorAuth>({
    id: 'keyed',
    displayName: 'Keyed',
    kinds: ['document'],
    settings: z.object({}),
    auth: {
      type: 'api_key',
      label: 'Keyed API key',
      placement: { ...placement, format: (key: string) => key },
      async identify({ key }, fetch) {
        const response = await fetch(`${API}/me`, { headers: { 'x-api-key': key } });
        if (response.status === 401) throw new ConnectorError('reconnect_required', 'bad key');
        const me = (await response.json()) as { id: string; email: string };
        return { subject: me.id, label: me.email };
      },
    },
    capabilities: [zones],
  });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let calls: Request[];

const fetch: Fetch = async (input, init) => {
  const request = new Request(input, init);
  calls.push(request);
  const given = [
    request.headers.get('x-api-key'),
    new URL(request.url).searchParams.get('api_key'),
  ];
  if (!given.includes(KEY)) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (request.url.startsWith(`${API}/me`))
    return Response.json({ id: 'u-42', email: 'ann@keyed.example' });
  return Response.json({ count: 3 });
};

async function setUp(placement: { in: 'header' | 'query'; name: string }) {
  const registry = new ConnectorRegistry().add(keyed(placement), {});
  const vault = await Vault.fromKey(Vault.generateKey());
  const connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch,
  });
  const access = new Access({ log: storage.system.accessLog, registry, connections, fetch });
  return { connections, access };
}

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());
beforeEach(async () => {
  await harness.reset();
  await harness.addUser('owner', 'owner@example.com');
  calls = [];
});

describe('an API key account', () => {
  test('connects with a key the provider accepts, kept sealed and never refreshed', async () => {
    const { connections } = await setUp({ in: 'header', name: 'X-Api-Key' });
    const { connection, kinds } = await connections.connectKey(idOf('user', 'owner'), 'keyed', KEY);
    expect(connection).toMatchObject({ connector: 'keyed', label: 'ann@keyed.example' });
    expect(kinds).toEqual(['document']);
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(row!.subject).toBe('u-42');
    expect(row!.expiresAt).toBeNull();
    const secrets = await storage.system.connections.secrets(row!.id);
    expect(secrets!.accessToken).not.toContain(KEY);
    expect(secrets!.refreshToken).toBeNull();
    expect(await connections.accessToken(row!)).toBe(KEY);
  });

  test('a key the provider refuses connects nothing', async () => {
    const { connections } = await setUp({ in: 'header', name: 'X-Api-Key' });
    await expect(
      connections.connectKey(idOf('user', 'owner'), 'keyed', 'wrong'),
    ).rejects.toMatchObject({
      reason: 'reconnect_required',
    });
    expect(await storage.system.connections.list(idOf('user', 'owner'))).toEqual([]);
  });

  test('every call carries the key in its header, not as a bearer token', async () => {
    const { connections, access } = await setUp({ in: 'header', name: 'X-Api-Key' });
    await connections.connectKey(idOf('user', 'owner'), 'keyed', KEY);
    calls = [];
    const result = await access.run(own('owner'), {
      actor: 'client-1',
      capability: 'keyed.zones',
      input: {},
    });
    expect(result.output).toEqual({ count: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('x-api-key')).toBe(KEY);
    expect(calls[0]!.headers.get('authorization')).toBeNull();
    expect(calls[0]!.headers.get('x-trace')).toBe('t1');
  });

  test('or in the query, when its connector says so', async () => {
    const { connections, access } = await setUp({ in: 'query', name: 'api_key' });
    await connections.connectKey(idOf('user', 'owner'), 'keyed', KEY);
    calls = [];
    const result = await access.run(own('owner'), {
      actor: 'client-1',
      capability: 'keyed.zones',
      input: {},
    });
    expect(result.output).toEqual({ count: 3 });
    expect(new URL(calls[0]!.url).searchParams.get('api_key')).toBe(KEY);
    expect(calls[0]!.headers.get('authorization')).toBeNull();
    // A header of the same name as the connector's own is sent as it is: the key is not in a header.
    expect(calls[0]!.headers.get('x-api-key')).toBe('not the key');
  });
});

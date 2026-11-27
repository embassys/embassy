/**
 * Two server instances refreshing one connection at once (D246), against a
 * provider that rotates refresh tokens and refuses one used twice: one
 * refresh reaches the provider, both get its tokens, and no refresh writes
 * over newer tokens.
 */
import {
  ConnectorError,
  ConnectorRegistry,
  defineCapability,
  defineConnector,
  type OAuthTokens,
} from '@embassys/connector-sdk';
import { idOf, type Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { Connections, Vault } from '../src/index.ts';

/** A provider whose refresh tokens work once: each refresh gives a new one and spends the old. */
const provider = {
  serial: 0,
  current: 'refresh-0',
  refreshes: 0,
  /** Held until the test lets the provider answer, when set. */
  gate: null as Promise<void> | null,
  issue(): OAuthTokens {
    this.serial += 1;
    this.current = `refresh-${this.serial}`;
    return {
      accessToken: `access-${this.serial}`,
      refreshToken: this.current,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      scopes: ['read'],
    };
  },
};

const echo = defineCapability<{ id: string }, z.ZodObject<{}>, z.ZodObject<{}>>({
  id: 'rotating.echo',
  toolName: 'rotating_echo',
  kind: 'calendar',
  effect: 'read',
  title: 'Echo',
  description: 'Echo',
  input: z.object({}),
  output: z.object({}),
  approval: { rule: { match: 'exact' }, asks: 'wants your echo', purpose: 'See your echo' },
  run: async () => ({}),
});

const rotating = defineConnector({
  id: 'rotating',
  displayName: 'Rotating',
  kinds: ['calendar'],
  settings: z.object({ id: z.string() }),
  auth: {
    type: 'oauth2',
    authorizeUrl: ({ state }) => `https://provider.example/auth?state=${state}`,
    exchange: async () => provider.issue(),
    refresh: async ({ refreshToken }) => {
      provider.refreshes += 1;
      // The token is checked and spent when the request arrives, as a provider does.
      if (refreshToken !== provider.current) throw new ConnectorError('reconnect_required');
      const tokens = provider.issue();
      if (provider.gate) await provider.gate;
      return tokens;
    },
    identify: async () => ({ subject: 'acct-1', label: 'noor@example.com' }),
    checkScopes: () => null,
  },
  capabilities: [echo],
});

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let now = new Date('2026-10-17T12:00:00Z');
let one: Connections;
let two: Connections;

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  await harness.addUser('noor', 'noor@example.com');
  Object.assign(provider, { serial: 0, current: 'refresh-0', refreshes: 0, gate: null });
  now = new Date('2026-10-17T12:00:00Z');
  // Two instances of one server: the same database and deploy key, nothing else shared.
  const vault = await Vault.fromKey(Vault.generateKey());
  const instance = () =>
    new Connections({
      store: storage.system.connections,
      registry: new ConnectorRegistry().add(rotating, { id: 'x' }),
      vault,
      publicUrl: 'https://tenant.example',
      fetch: () => Promise.reject(new Error('no network in tests')),
      now: () => now,
    });
  one = instance();
  two = instance();
});

async function connect(via = one) {
  const url = new URL(await via.start(idOf('user', 'noor'), 'rotating'));
  await via.complete(idOf('user', 'noor'), 'rotating', url.searchParams.get('state')!, 'good');
  const [row] = await storage.system.connections.list(idOf('user', 'noor'));
  return row!;
}

test('two instances refreshing at once make one refresh and share its tokens', async () => {
  const row = await connect();
  now = new Date('2026-10-17T12:59:30Z');
  let open!: () => void;
  provider.gate = new Promise((resolve) => (open = resolve));
  const calls = [one, two, one, two].map((instance) => instance.accessToken(row));
  await new Promise((resolve) => setTimeout(resolve, 300));
  open();
  expect(await Promise.all(calls)).toEqual(['access-2', 'access-2', 'access-2', 'access-2']);
  expect(provider.refreshes).toBe(1);
  // The rotated refresh token was kept: the next refresh, from either instance, works.
  now = new Date('2026-10-17T13:59:30Z');
  expect(await two.accessToken(row)).toBe('access-3');
  expect(await one.accessToken(row)).toBe('access-3');
  expect(provider.refreshes).toBe(2);
  const [after] = await storage.system.connections.list(idOf('user', 'noor'));
  expect(after!.status).toBe('active');
});

test('a refresh never writes over newer tokens', async () => {
  const row = await connect();
  now = new Date('2026-10-17T12:59:30Z');
  let open!: () => void;
  provider.gate = new Promise((resolve) => (open = resolve));
  const refreshing = one.accessToken(row);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Meanwhile the account is connected again, on the other instance: its tokens are newer.
  provider.gate = null;
  await connect(two);
  open();
  expect(await refreshing).toBe('access-3');
  expect(await two.accessToken(row)).toBe('access-3');
  const [after] = await storage.system.connections.list(idOf('user', 'noor'));
  expect(after!.expiresAt).toEqual(new Date(now.getTime() + 60 * 60 * 1000));
});

test('an instance holding an older row uses the tokens another refreshed', async () => {
  const row = await connect();
  now = new Date('2026-10-17T12:59:30Z');
  expect(await one.accessToken(row)).toBe('access-2');
  // The other instance still has the row from before, with the old expiry.
  expect(await two.accessToken(row)).toBe('access-2');
  expect(provider.refreshes).toBe(1);
  const [after] = await storage.system.connections.list(idOf('user', 'noor'));
  expect(after!.status).toBe('active');
});

import { idOf } from '@embassys/storage';
import {
  ConnectorError,
  ConnectorRegistry,
  defineCapability,
  defineConnector,
  type OAuthTokens,
} from '@embassys/connector-sdk';
import type { AccessLogStore, Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { Access, AccessError, Connections, SERVICE_OFF_MESSAGE, Vault } from '../src/index.ts';
import { CURSOR_TTL_SECONDS } from '../src/cursor.ts';
import type { Authorized } from '../src/grant.ts';
import { own, permissionRow, underPermission } from './grants.ts';

/** A provider double whose behaviour each test sets. */
const provider = {
  tokens: (): OAuthTokens => ({
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: new Date('2026-10-17T13:00:00Z'),
    scopes: ['read'],
  }),
  refresh: (): OAuthTokens => ({
    accessToken: 'access-2',
    refreshToken: null,
    expiresAt: new Date('2026-10-17T14:00:00Z'),
    scopes: [],
  }),
  subject: 'acct-1',
  label: 'owner@provider.example',
  run: (token: string): { items: string[] } => ({ items: [token] }),
  /** Events per account subject, then per page cursor ('' for the first page). */
  pages: {} as Record<string, Record<string, { events: Agenda[]; next: string | null }>>,
  failing: new Set<string>(),
};

interface Agenda {
  id: string;
  start: string;
}

const agenda = defineCapability<
  { id: string },
  z.ZodObject<{
    query: z.ZodOptional<z.ZodString>;
    pageSize: z.ZodDefault<z.ZodNumber>;
    cursor: z.ZodOptional<z.ZodString>;
  }>,
  z.ZodObject<{
    range: z.ZodString;
    events: z.ZodArray<z.ZodObject<{ id: z.ZodString; start: z.ZodString }>>;
    next: z.ZodNullable<z.ZodString>;
  }>
>({
  id: 'test.agenda',
  toolName: 'test_agenda',
  kind: 'calendar',
  effect: 'read',
  title: 'Agenda',
  description: 'Lists events',
  input: z.object({
    query: z.string().optional(),
    pageSize: z.number().default(25),
    cursor: z.string().optional(),
  }),
  output: z.object({
    range: z.string(),
    events: z.array(z.object({ id: z.string(), start: z.string() })),
    next: z.string().nullable(),
  }),
  list: { records: 'events', orderBy: 'start', cursor: { input: 'cursor', output: 'next' } },
  approval: {
    rule: { match: 'exact', ignore: ['cursor'] },
    asks: 'wants your agenda',
    purpose: 'See your agenda',
  },
  run: async (context, input) => {
    if (provider.failing.has(context.account.subject)) throw new ConnectorError('rate_limited');
    const page = provider.pages[context.account.subject]?.[input.cursor ?? ''];
    if (!page) throw new ConnectorError('invalid_input', `no page ${input.cursor}`);
    return { range: 'week', events: page.events, next: page.next };
  },
});

const post = defineCapability<
  { id: string },
  z.ZodObject<{ text: z.ZodString }>,
  z.ZodObject<{ posted: z.ZodString }>
>({
  id: 'test.post',
  toolName: 'test_post',
  kind: 'calendar',
  effect: 'write',
  title: 'Post',
  description: 'Writes',
  input: z.object({ text: z.string() }),
  output: z.object({ posted: z.string() }),
  approval: { rule: { match: 'exact' }, asks: 'wants to post', purpose: 'Post' },
  run: async (context, input) => ({ posted: `${context.account.label}: ${input.text}` }),
});

const echo = defineCapability<
  { id: string },
  z.ZodObject<{ n: z.ZodNumber }>,
  z.ZodObject<{ items: z.ZodArray<z.ZodString> }>
>({
  id: 'test.items',
  toolName: 'test_items',
  kind: 'calendar',
  effect: 'read',
  title: 'Items',
  description: 'Returns items',
  input: z.object({ n: z.number().int().min(1) }),
  output: z.object({ items: z.array(z.string()) }),
  approval: { rule: { match: 'exact' }, asks: 'wants your items', purpose: 'See your items' },
  run: async (context) => provider.run(await context.accessToken()),
});

const fake = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  kinds: ['calendar'],
  settings: z.object({ id: z.string() }),
  auth: {
    type: 'oauth2',
    authorizeUrl: ({ state, codeChallenge, redirectUri, kinds }) =>
      `https://provider.example/auth?${new URLSearchParams({ state, code_challenge: codeChallenge, redirect_uri: redirectUri, scope: kinds.join(' ') })}`,
    exchange: async ({ code }) => {
      if (code !== 'good') throw new ConnectorError('upstream_error');
      return provider.tokens();
    },
    refresh: async () => provider.refresh(),
    identify: async () => ({ subject: provider.subject, label: provider.label }),
    checkScopes: (scopes) => (scopes.includes('read') ? null : 'read was not granted'),
  },
  capabilities: [echo, agenda, post],
});

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let connections: Connections;
let access: Access;
let now = new Date('2026-10-17T12:00:00Z');

/**
 * The access log with each entry stamped by the test clock, a millisecond after
 * the one before. The database's own time can give entries written in the same
 * millisecond one timestamp, and then they list in no fixed order.
 */
function inOrder(log: AccessLogStore, clock: () => Date): AccessLogStore {
  let tick = 0;
  return {
    ...log,
    record: (entry) => log.record({ ...entry, at: new Date(clock().getTime() + tick++) }),
  };
}

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  await harness.addUser('owner', 'owner@example.com');
  await harness.addUser('other', 'other@example.com');
  const registry = new ConnectorRegistry().add(fake, { id: 'x' });
  const vault = await Vault.fromKey(Vault.generateKey());
  const fetch = () => Promise.reject(new Error('no network in tests'));
  now = new Date('2026-10-17T12:00:00Z');
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch,
    now: () => now,
  });
  access = new Access({
    log: inOrder(storage.system.accessLog, () => now),
    registry,
    connections,
    fetch,
    now: () => now,
  });
});

async function connect(owner = 'owner') {
  const url = new URL(await connections.start(idOf('user', owner), 'fake'));
  expect(url.searchParams.get('redirect_uri')).toBe(
    'https://tenant.example/v1/connections/fake/callback',
  );
  return connections.complete(idOf('user', owner), 'fake', url.searchParams.get('state')!, 'good');
}

describe('vault', () => {
  test('seals and opens; refuses another context or key', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const sealed = await vault.seal('secret', 'ctx');
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain('secret');
    expect(await vault.open(sealed, 'ctx')).toBe('secret');
    await expect(vault.open(sealed, 'other')).rejects.toThrow();
    await expect((await Vault.fromKey(Vault.generateKey())).open(sealed, 'ctx')).rejects.toThrow();
    await expect(Vault.fromKey('c2hvcnQ')).rejects.toThrow(/32 bytes/);
  });
});

describe('connections', () => {
  test('connects once per state and stores sealed tokens', async () => {
    const url = new URL(await connections.start(idOf('user', 'owner'), 'fake'));
    const state = url.searchParams.get('state')!;
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(
      connections.complete(idOf('user', 'other'), 'fake', state, 'good'),
    ).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    const summary = await connections.complete(idOf('user', 'owner'), 'fake', state, 'good');
    expect(summary).toMatchObject({
      connector: 'fake',
      label: 'owner@provider.example',
      status: 'active',
      scopes: ['read'],
    });
    await expect(
      connections.complete(idOf('user', 'owner'), 'fake', state, 'good'),
    ).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(row).not.toHaveProperty('accessToken');
    const tokens = await storage.system.connections.secrets(row!.id);
    expect(tokens!.accessToken).not.toContain('access-1');
    expect(tokens!.refreshToken).not.toContain('refresh-1');
  });

  test('expired attempts are refused', async () => {
    const state = new URL(await connections.start(idOf('user', 'owner'), 'fake')).searchParams.get(
      'state',
    )!;
    now = new Date(now.getTime() + 11 * 60 * 1000);
    await expect(
      connections.complete(idOf('user', 'owner'), 'fake', state, 'good'),
    ).rejects.toMatchObject({
      reason: 'invalid_state',
    });
  });

  test('refuses consent without the needed scope', async () => {
    const original = provider.tokens;
    provider.tokens = () => ({ ...original(), scopes: [] });
    try {
      const state = new URL(
        await connections.start(idOf('user', 'owner'), 'fake'),
      ).searchParams.get('state')!;
      await expect(
        connections.complete(idOf('user', 'owner'), 'fake', state, 'good'),
      ).rejects.toMatchObject({
        reason: 'consent_incomplete',
      });
    } finally {
      provider.tokens = original;
    }
  });

  test('reconnecting the same account updates it and keeps the refresh token', async () => {
    const first = await connect();
    const original = provider.tokens;
    provider.tokens = () => ({ ...original(), accessToken: 'access-9', refreshToken: null });
    try {
      const second = await connect();
      expect(second.id).toBe(first.id);
      const [row] = await storage.system.connections.list(idOf('user', 'owner'));
      expect((await storage.system.connections.secrets(row!.id))!.refreshToken).not.toBeNull();
    } finally {
      provider.tokens = original;
    }
  });

  test('refreshes an expiring token, and marks the connection when the provider refuses', async () => {
    await connect();
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    const first = await storage.system.connections.secrets(row!.id);
    expect(await connections.accessToken(row!)).toBe('access-1');
    now = new Date('2026-10-17T12:59:30Z');
    expect(await connections.accessToken(row!)).toBe('access-2');
    const [refreshed] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(refreshed!.expiresAt?.toISOString()).toBe('2026-10-17T14:00:00.000Z');
    // The refresh token the provider left out is kept.
    expect((await storage.system.connections.secrets(row!.id))!.refreshToken).toBe(
      first!.refreshToken,
    );

    const original = provider.refresh;
    provider.refresh = () => {
      throw new ConnectorError('reconnect_required');
    };
    try {
      now = new Date('2026-10-17T15:00:00Z');
      await expect(connections.accessToken(refreshed!)).rejects.toMatchObject({
        reason: 'reconnect_required',
      });
      const [marked] = await storage.system.connections.list(idOf('user', 'owner'));
      expect(marked!.status).toBe('reconnect_required');
    } finally {
      provider.refresh = original;
    }
  });

  test('calls at once, or later with the same stale row, share one refresh', async () => {
    await connect();
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    const original = provider.refresh;
    let refreshes = 0;
    provider.refresh = () => {
      refreshes += 1;
      return original();
    };
    try {
      now = new Date('2026-10-17T12:59:30Z');
      const tokens = await Promise.all([1, 2, 3].map(() => connections.accessToken(row!)));
      expect(tokens).toEqual(['access-2', 'access-2', 'access-2']);
      expect(await connections.accessToken(row!)).toBe('access-2');
      expect(refreshes).toBe(1);
      // Once those tokens are about to expire too, the next call refreshes again.
      now = new Date('2026-10-17T13:59:30Z');
      await connections.accessToken(row!);
      expect(refreshes).toBe(2);
    } finally {
      provider.refresh = original;
    }
  });

  test("lists only the owner's connections and removes them", async () => {
    const mine = await connect();
    expect(await connections.list(idOf('user', 'other'))).toEqual([]);
    expect(await connections.remove(idOf('user', 'other'), mine.id)).toBe(false);
    expect(await connections.remove(idOf('user', 'owner'), mine.id)).toBe(true);
    expect(await connections.list(idOf('user', 'owner'))).toEqual([]);
  });
});

describe('kinds of data', () => {
  test('connecting one kind asks only for it and remembers where to return', async () => {
    await expect(
      connections.begin(idOf('user', 'owner'), 'fake', { kind: 'email' }),
    ).rejects.toMatchObject({
      reason: 'unknown_capability',
    });
    const begun = await connections.begin(idOf('user', 'owner'), 'fake', {
      kind: 'calendar',
      returnTo: 'https://tenant.example/app/connections/callback',
    });
    expect(begun.expiresIn).toBe(600);
    expect(new URL(begun.url).searchParams.get('scope')).toBe('calendar');
    expect(
      new URL(await connections.start(idOf('user', 'owner'), 'fake')).searchParams.get('scope'),
    ).toBe('calendar');
    const attempt = await connections.take(idOf('user', 'owner'), 'fake', begun.state);
    expect(attempt).toMatchObject({
      kind: 'calendar',
      returnTo: 'https://tenant.example/app/connections/callback',
    });
    expect((await connections.finish(attempt, 'good')).kinds).toEqual(['calendar']);
  });

  test('a disconnected kind is not used, and removing the last one removes the account', async () => {
    const mine = await connect();
    expect(await connections.products(idOf('user', 'owner'))).toMatchObject([
      { connection: { id: mine.id }, product: { kind: 'calendar', status: 'connected' } },
    ]);
    const run = () =>
      access.run(own('owner'), { actor: 'c', capability: 'test.items', input: { n: 1 } });
    expect(await connections.disconnect(idOf('user', 'other'), mine.id, 'calendar')).toBeNull();
    // Its only kind gone, the account's consent is revoked (the fake provider cannot).
    expect(await connections.disconnect(idOf('user', 'owner'), mine.id, 'calendar')).toMatchObject({
      product: { status: 'disconnected' },
      revoked: false,
    });
    await expect(run()).rejects.toMatchObject({ reason: 'not_connected' });
    await connect();
    expect((await run()).accounts).toHaveLength(1);

    expect(await connections.removeKind(idOf('user', 'owner'), mine.id, 'calendar')).toMatchObject({
      deleted: true,
    });
    expect(await connections.list(idOf('user', 'owner'))).toEqual([]);
  });
});

describe('access', () => {
  test("runs a capability on the owner's connection and logs it", async () => {
    const connection = await connect();
    const result = await access.run(own('owner'), {
      actor: 'client-1',
      capability: 'test.items',
      input: { n: 1 },
    });
    expect(result).toEqual({
      accounts: [{ id: connection.id, connector: 'fake', label: 'owner@provider.example' }],
      skipped: [],
      output: { items: ['access-1'] },
    });
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log).toMatchObject([
      {
        actor: 'client-1',
        capability: 'test.items',
        outcome: 'ok',
        records: 1,
        connectionId: connection.id,
        // The size of `{"items":["access-1"]}`.
        bytes: 22,
        latencyMs: expect.any(Number),
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    ]);
  });

  test('refuses without a connection, with bad input or an unknown capability, and logs why', async () => {
    await expect(
      access.run(own('owner'), { actor: 'c', capability: 'test.items', input: { n: 1 } }),
    ).rejects.toMatchObject({
      reason: 'not_connected',
    });
    await connect();
    await expect(
      access.run(own('owner'), { actor: 'c', capability: 'test.items', input: { n: 0 } }),
    ).rejects.toBeInstanceOf(AccessError);
    await expect(
      access.run(own('owner'), { actor: 'c', capability: 'nope', input: {} }),
    ).rejects.toMatchObject({
      reason: 'unknown_capability',
    });
    const outcomes = (await storage.system.accessLog.list(idOf('user', 'owner'))).map(
      (row) => row.outcome,
    );
    expect(outcomes).toEqual(['unknown_capability', 'invalid_input', 'not_connected']);
  });

  test('turns connector failures into access errors', async () => {
    await connect();
    const original = provider.run;
    provider.run = () => {
      throw new ConnectorError('rate_limited', '429', { retryAfter: 30 });
    };
    try {
      await expect(
        access.run(own('owner'), { actor: 'c', capability: 'test.items', input: { n: 1 } }),
      ).rejects.toMatchObject({
        name: 'AccessError',
        reason: 'rate_limited',
        retryAfter: 30,
      });
    } finally {
      provider.run = original;
    }
  });

  test('a service the admin turned off is refused before the provider is called, and logged', async () => {
    await connect();
    let off = true;
    const switched = new Access({
      log: inOrder(storage.system.accessLog, () => now),
      registry: new ConnectorRegistry().add(fake, { id: 'x' }),
      connections,
      fetch: () => Promise.reject(new Error('no network in tests')),
      now: () => now,
      off: (connector, kind) => (off ? `${connector}_${kind}` : null),
    });
    const original = provider.run;
    let calls = 0;
    provider.run = (token) => {
      calls += 1;
      return original(token);
    };
    const run = () =>
      switched.run(own('owner'), { actor: 'c', capability: 'test.items', input: { n: 1 } });
    try {
      await expect(run()).rejects.toMatchObject({
        reason: 'integration_disabled:fake_calendar',
        detail: SERVICE_OFF_MESSAGE,
      });
      expect(calls).toBe(0);
      const [logged] = await storage.system.accessLog.list(idOf('user', 'owner'));
      expect(logged).toMatchObject({ outcome: 'integration_disabled:fake_calendar' });
      off = false;
      await expect(run()).resolves.toMatchObject({ output: { items: [expect.any(String)] } });
      expect(calls).toBe(1);
    } finally {
      provider.run = original;
    }
  });

  test("another owner never reaches this owner's connection", async () => {
    await connect();
    await expect(
      access.run(own('other'), { actor: 'c', capability: 'test.items', input: { n: 1 } }),
    ).rejects.toMatchObject({
      reason: 'not_connected',
    });
  });
});

describe('several accounts', () => {
  async function connectAs(subject: string, label: string) {
    const saved = { subject: provider.subject, label: provider.label };
    provider.subject = subject;
    provider.label = label;
    try {
      return await connect();
    } finally {
      Object.assign(provider, saved);
    }
  }
  const run = (capability: string, input: unknown, account?: string) =>
    access.run(own('owner'), { actor: 'c', capability, input, account });

  let home: Awaited<ReturnType<typeof connect>>;
  let work: Awaited<ReturnType<typeof connect>>;
  beforeEach(async () => {
    home = await connectAs('acct-1', 'home@provider.example');
    work = await connectAs('acct-2', 'work@provider.example');
    provider.failing.clear();
    provider.pages = {
      'acct-1': {
        // `~` is not in base64url, so a sealed cursor can hold this token only in the clear.
        '': { events: [{ id: 'h1', start: '2026-10-18T09:00:00Z' }], next: 'h~2' },
        'h~2': { events: [{ id: 'h2', start: '2026-10-19T09:00:00Z' }], next: null },
      },
      'acct-2': {
        '': {
          events: [
            { id: 'w1', start: '2026-10-18T08:00:00+02:00' },
            { id: 'w2', start: '2026-10-18T12:00:00Z' },
          ],
          next: null,
        },
      },
    };
  });

  test('a read covers every account, merged by time and tagged with its account', async () => {
    const result = await run('test.agenda', {});
    expect(result.accounts.map((a) => a.label)).toEqual([
      'home@provider.example',
      'work@provider.example',
    ]);
    const output = result.output as { range: string; events: Record<string, string>[] };
    expect(output.range).toBe('week');
    expect(output.events.map((e) => [e.id, e.account, e.account_id])).toEqual([
      ['w1', 'work@provider.example', work.id],
      ['h1', 'home@provider.example', home.id],
      ['w2', 'work@provider.example', work.id],
    ]);
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log.map((row) => [row.connectionId, row.outcome])).toEqual(
      expect.arrayContaining([
        [home.id, 'ok'],
        [work.id, 'ok'],
      ]),
    );
    expect(log).toHaveLength(2);
  });

  test('one cursor pages on through the accounts that have more', async () => {
    const first = (await run('test.agenda', {})).output as { next: string };
    // Sealed with the server's key: the provider's page tokens are not in it.
    expect(first.next).toMatch(/^v1\./);
    expect(first.next).not.toContain('h~2');
    const second = await run('test.agenda', { cursor: first.next });
    expect(second.accounts.map((a) => a.label)).toEqual(['home@provider.example']);
    expect(second.output).toMatchObject({ events: [{ id: 'h2' }], next: null });
  });

  test('a valid next page keeps paging across several accounts', async () => {
    provider.pages['acct-1'] = {
      '': { events: [{ id: 'h1', start: '2026-10-18T09:00:00Z' }], next: 'h-2' },
      'h-2': { events: [{ id: 'h2', start: '2026-10-19T09:00:00Z' }], next: 'h-3' },
      'h-3': { events: [{ id: 'h3', start: '2026-10-20T09:00:00Z' }], next: null },
    };
    provider.pages['acct-2'] = {
      '': { events: [{ id: 'w1', start: '2026-10-18T08:00:00Z' }], next: 'w-2' },
      'w-2': { events: [{ id: 'w2', start: '2026-10-19T08:00:00Z' }], next: null },
    };
    const ids = (result: Awaited<ReturnType<typeof run>>) =>
      (result.output as { events: { id: string }[] }).events.map((e) => e.id);
    const first = await run('test.agenda', { query: 'x', pageSize: 10 });
    expect(ids(first)).toEqual(['w1', 'h1']);
    const next1 = (first.output as { next: string }).next;
    // A page later the same cursor still continues, under the read's first clock.
    now = new Date(now.getTime() + 5 * 60 * 1000);
    const second = await run('test.agenda', { query: 'x', pageSize: 10, cursor: next1 });
    expect(second.accounts.map((a) => a.label)).toEqual([
      'home@provider.example',
      'work@provider.example',
    ]);
    expect(ids(second)).toEqual(['w2', 'h2']);
    const next2 = (second.output as { next: string }).next;
    expect(next2).toEqual(expect.any(String));
    const third = await run('test.agenda', { query: 'x', pageSize: 10, cursor: next2 });
    expect(third.accounts.map((a) => a.label)).toEqual(['home@provider.example']);
    expect(ids(third)).toEqual(['h3']);
    expect(third.output).toMatchObject({ next: null });
    // A page size left out is its default, so it continues a read of 25.
    const byDefault = (await run('test.agenda', {})).output as { next: string };
    await expect(
      run('test.agenda', { pageSize: 25, cursor: byDefault.next }),
    ).resolves.toMatchObject({ accounts: [{ label: 'home@provider.example' }, expect.anything()] });
  });

  test('a forged, edited or foreign cursor is refused with the client API’s reasons', async () => {
    const next = ((await run('test.agenda', {})).output as { next: string }).next;
    for (const bad of ['made-up', 'h-2', 'v1.AAAA', 'x'.repeat(70000)])
      await expect(run('test.agenda', { cursor: bad })).rejects.toMatchObject({
        reason: 'cursor_invalid',
        detail: 'cursor is malformed',
      });
    // One character of the sealed body changed.
    const at = next.length - 5;
    const edited = next.slice(0, at) + (next[at] === 'A' ? 'B' : 'A') + next.slice(at + 1);
    await expect(run('test.agenda', { cursor: edited })).rejects.toMatchObject({
      reason: 'cursor_invalid',
      detail: 'cursor signature does not verify',
    });
    // Sealed by another server's key.
    const elsewhere = new Access({
      log: storage.system.accessLog,
      registry: new ConnectorRegistry().add(fake, { id: 'x' }),
      connections,
      fetch: () => Promise.reject(new Error('no network in tests')),
      now: () => now,
      vault: await Vault.fromKey(Vault.generateKey()),
    });
    const foreign = (
      (await elsewhere.run(own('owner'), { actor: 'c', capability: 'test.agenda', input: {} }))
        .output as { next: string }
    ).next;
    await expect(run('test.agenda', { cursor: foreign })).rejects.toMatchObject({
      reason: 'cursor_invalid',
      detail: 'cursor signature does not verify',
    });
    // The refusal is in the owner's access log, as other refusals are.
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log.map((row) => row.outcome)).toContain('cursor_invalid');
  });

  test('a cursor from another caller or grant is refused', async () => {
    const next = ((await run('test.agenda', {})).output as { next: string }).next;
    const as = (grant: Authorized, actor = 'c') =>
      access.run(grant, { actor, capability: 'test.agenda', input: { cursor: next } });
    await expect(as(own('owner'), 'another-assistant')).rejects.toMatchObject({
      reason: 'cursor_mismatch:credential',
      message: 'cursor_mismatch:credential: cursor was issued to a different agent',
    });
    const accounts = [home.id, work.id];
    await expect(
      as(
        underPermission(permissionRow({ id: idOf('permission', 'p-1'), connectionIds: accounts })),
      ),
    ).rejects.toMatchObject({
      reason: 'cursor_mismatch:grant',
      detail: 'cursor was issued for a different grant',
    });
    // The same permission's cursor, followed by someone else's assistant.
    const held = permissionRow({ id: idOf('permission', 'p-2'), connectionIds: accounts });
    const first = (
      (
        await access.run(underPermission(held), {
          actor: 'c',
          capability: 'test.agenda',
          input: {},
        })
      ).output as { next: string }
    ).next;
    await expect(
      access.run(underPermission({ ...held, holderId: idOf('user', 'other') }), {
        actor: 'c',
        capability: 'test.agenda',
        input: { cursor: first },
      }),
    ).rejects.toMatchObject({ reason: 'cursor_mismatch:credential' });
  });

  test('a permission grant runs on its accounts only, and the access log names it and its holder', async () => {
    const at = new Date();
    const { permission: asked } = await storage.system.permissions.request(
      {
        ownerId: idOf('user', 'owner'),
        holderId: idOf('user', 'other'),
        capability: 'test.agenda',
        terms: { inputs: {} },
        termsKey: 'agenda',
        purpose: 'See the agenda',
        requestedBy: 'client-9',
        requestExpiresAt: new Date(at.getTime() + 60_000),
        askedUntil: null,
      },
      at,
    );
    const permission = (await storage.system.permissions.approve(
      asked.id,
      idOf('user', 'owner'),
      { once: false, validUntil: null, connectionIds: [home.id, work.id] },
      at,
    ))!;
    // Of the permission's accounts, the call may use only those its grant names.
    const result = await access.run(underPermission(permission, [work.id]), {
      actor: 'client-9',
      capability: 'test.agenda',
      input: {},
    });
    expect(result.accounts.map((a) => a.id)).toEqual([work.id]);
    await expect(
      access.run(underPermission(permission, [work.id]), {
        actor: 'client-9',
        capability: 'test.agenda',
        input: {},
        account: 'home@provider.example',
      }),
    ).rejects.toMatchObject({ reason: 'account_not_granted' });
    const [refused, ran] = await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 2 });
    expect(ran).toMatchObject({
      permissionId: permission.id,
      requesterId: idOf('user', 'other'),
      actor: 'client-9',
      connectionId: work.id,
      outcome: 'ok',
    });
    expect(refused).toMatchObject({
      permissionId: permission.id,
      outcome: 'account_not_granted',
    });
    // The owner's own grant names no permission, on every account.
    await run('test.agenda', {});
    const [own] = await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 1 });
    expect(own).toMatchObject({ permissionId: null, requesterId: idOf('user', 'owner') });
  });

  test('a cursor reused with other inputs or other accounts is refused', async () => {
    const next = ((await run('test.agenda', { query: 'lunch' })).output as { next: string }).next;
    const mismatch = {
      reason: 'cursor_mismatch:query',
      detail:
        'cursor was issued for different query parameters; start the read again with these parameters',
    };
    await expect(run('test.agenda', { query: 'dinner', cursor: next })).rejects.toMatchObject(
      mismatch,
    );
    // The page size is part of the query.
    await expect(
      run('test.agenda', { query: 'lunch', pageSize: 5, cursor: next }),
    ).rejects.toMatchObject(mismatch);
    // A merged read's cursor does not continue a read of one of its accounts.
    await expect(
      run('test.agenda', { query: 'lunch', cursor: next }, 'home@provider.example'),
    ).rejects.toMatchObject(mismatch);
    // The same inputs continue.
    await expect(run('test.agenda', { query: 'lunch', cursor: next })).resolves.toMatchObject({
      output: { events: [{ id: 'h2' }] },
    });
  });

  test('a cursor expires 15 minutes after the read’s first page', async () => {
    const next = ((await run('test.agenda', {})).output as { next: string }).next;
    now = new Date(now.getTime() + (CURSOR_TTL_SECONDS + 1) * 1000);
    await expect(run('test.agenda', { cursor: next })).rejects.toMatchObject({
      reason: 'cursor_invalid',
      detail: 'cursor has expired; start the read again',
    });
  });

  test('a failing account is skipped and reported, not the whole read', async () => {
    provider.failing.add('acct-1');
    const result = await run('test.agenda', {});
    expect(result.accounts.map((a) => a.label)).toEqual(['work@provider.example']);
    expect(result.skipped).toEqual([
      { id: home.id, connector: 'fake', label: 'home@provider.example', reason: 'rate_limited' },
    ]);
    expect(result.output).toMatchObject({
      skipped_accounts: [
        { account: 'home@provider.example', account_id: home.id, reason: 'rate_limited' },
      ],
      note: expect.stringContaining('do not ask the owner for a new permission'),
    });
    provider.failing.add('acct-2');
    await expect(run('test.agenda', {})).rejects.toMatchObject({ reason: 'rate_limited' });
  });

  test('an account that needs reconnecting is skipped with that reason', async () => {
    await storage.system.connections.setStatus(home.id, 'reconnect_required');
    const result = await run('test.agenda', {});
    expect(result.skipped.map((s) => [s.label, s.reason])).toEqual([
      ['home@provider.example', 'reconnect_required'],
    ]);
  });

  test('a read can name one account, by email address or ID', async () => {
    const byLabel = await run('test.agenda', {}, 'WORK@provider.example');
    expect(byLabel.accounts.map((a) => a.id)).toEqual([work.id]);
    expect(byLabel.output).toMatchObject({ next: null, events: [{ id: 'w1' }, { id: 'w2' }] });
    const byId = await run('test.agenda', {}, home.id);
    expect(byId.output).toMatchObject({
      next: expect.stringMatching(/^v1\./),
      events: [{ account: 'home@provider.example' }],
    });
    // Its cursor continues that account, named either way.
    const cursor = (byId.output as { next: string }).next;
    await expect(run('test.agenda', { cursor }, 'home@provider.example')).resolves.toMatchObject({
      output: { events: [{ id: 'h2' }], next: null },
    });
    await expect(run('test.agenda', {}, 'someone@provider.example')).rejects.toMatchObject({
      reason: 'unknown_account',
    });
  });

  test('a write must name its account when there are several', async () => {
    await expect(run('test.post', { text: 'hi' })).rejects.toMatchObject({
      reason: 'account_required',
      detail: expect.stringContaining('home@provider.example, work@provider.example'),
    });
    const posted = await run('test.post', { text: 'hi' }, 'work@provider.example');
    expect(posted.output).toEqual({ posted: 'work@provider.example: hi' });
    // A read that cannot merge is treated like a write.
    await expect(run('test.items', { n: 1 })).rejects.toMatchObject({ reason: 'account_required' });
  });

  test('with one account left, a write needs no name', async () => {
    await connections.remove(idOf('user', 'owner'), home.id);
    expect((await run('test.post', { text: 'hi' })).output).toEqual({
      posted: 'work@provider.example: hi',
    });
  });
});

/**
 * The harness the permission tests share: a fake connector with a read over
 * a time range, a search, a write to recipients, an exact write and a
 * location, two people, Postgres storage reset before each test, and a clock
 * a waiting call advances. Tests read the exported state as it is now and
 * change it through the setters below.
 */
import { idOf } from '@embassys/storage';
import {
  calendarWindow,
  ConnectorRegistry,
  declaredRefusal,
  defineCapability,
  defineConnector,
  parseSearch,
  searchBounds,
  type RunContext,
} from '@embassys/connector-sdk';
import type { AccessLogStore, Permission, Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach } from 'vite-plus/test';
import * as z from 'zod';
import {
  Access,
  AccessError,
  AccessEvents,
  Connections,
  Permissions,
  Vault,
  type AccessEvent,
  type AccessEventsOptions,
  type CallRequest,
  type People,
  type Person,
  type PermissionsOptions,
} from '../../src/index.ts';

/** Which account the next connect makes. */
export let subject = 'acct-1';

/** The days a run kept to, in its record's ID, when the owner set a window (D249). */
const within = (context: RunContext<unknown>) =>
  context.window ? ` within ${context.window.from ?? '*'}..${context.window.to ?? '*'}` : '';

export const records = z.object({
  items: z.array(z.object({ id: z.string(), at: z.string() })),
  next: z.string().nullable(),
});

export const window = defineCapability<
  { id: string },
  z.ZodObject<{
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    cursor: z.ZodOptional<z.ZodString>;
  }>,
  typeof records
>({
  id: 'test.window',
  toolName: 'test_window',
  kind: 'calendar',
  effect: 'read',
  title: 'Window',
  description: 'Reads a range',
  input: z.object({
    from: z.string().optional(),
    to: z.string().optional(),
    cursor: z.string().optional(),
  }),
  output: records,
  list: { records: 'items', orderBy: 'at', cursor: { input: 'cursor', output: 'next' } },
  window: calendarWindow,
  approval: {
    rule: { match: 'window', from: 'from', to: 'to', maxDays: 30 },
    asks: 'wants to see your events',
    purpose: 'See your events',
  },
  run: async (context, input) => ({
    items: [
      {
        id: `${context.account.subject}:${input.from}..${input.to}${within(context)}`,
        at: input.from!,
      },
    ],
    next: input.cursor ? null : 'page-2',
  }),
});

export const search = defineCapability<
  { id: string },
  z.ZodObject<{ query: z.ZodString; cursor: z.ZodOptional<z.ZodString> }>,
  typeof records
>({
  id: 'test.search',
  toolName: 'test_search',
  kind: 'calendar',
  effect: 'read',
  title: 'Search',
  description: 'Searches',
  input: z.object({ query: z.string(), cursor: z.string().optional() }),
  output: records,
  list: { records: 'items', orderBy: 'at', cursor: { input: 'cursor', output: 'next' } },
  // The dates an email search names (D249).
  window: {
    field: 'received',
    bounds: (input) =>
      typeof input.query === 'string' ? searchBounds(parseSearch(input.query)) : null,
  },
  approval: {
    rule: { match: 'exact', ignore: ['cursor'], narrower: { query: 'search' } },
    asks: 'wants to search your email',
    purpose: 'Find your emails',
  },
  run: async (context, input) => ({
    items: [
      {
        id: `${context.account.subject}:${input.query}${within(context)}`,
        at: '2026-10-17T00:00:00Z',
      },
    ],
    next: input.cursor ? null : 'page-2',
  }),
});

/** What the fake send capability sent, as `to:body`. */
export let sent: string[] = [];

export const send = defineCapability<
  { id: string },
  z.ZodObject<{ to: z.ZodString; body: z.ZodOptional<z.ZodString> }>,
  z.ZodObject<{ sent: z.ZodString }>
>({
  id: 'test.send',
  toolName: 'test_send',
  kind: 'calendar',
  effect: 'write',
  title: 'Send',
  description: 'Sends',
  input: z.object({ to: z.string(), body: z.string().optional() }),
  output: z.object({ sent: z.string() }),
  approval: { rule: { match: 'recipients', to: 'to' }, asks: 'wants to send', purpose: 'Send' },
  run: async (_context, input) => {
    sent.push(`${input.to}:${input.body ?? ''}`);
    // Sent, and the provider's answer never came; this one cannot be looked up (D244).
    if (input.body === 'no answer') throw new AccessError('temporarily_unavailable', 'timed out');
    return { sent: input.to };
  },
});

/** What the fake exact write posted. */
export let posted: string[] = [];
/** The fake provider's own record of each post, by the operation ID it was sent with (D244). */
export let postedOps: Map<string, string> = new Map();

export const post = defineCapability<
  { id: string },
  z.ZodObject<{ text: z.ZodString }>,
  z.ZodObject<{ posted: z.ZodString }>
>({
  id: 'test.post',
  toolName: 'test_post',
  kind: 'calendar',
  effect: 'write',
  title: 'Post',
  description: 'Posts one exact text',
  input: z.object({ text: z.string() }),
  output: z.object({ posted: z.string() }),
  approval: { rule: { match: 'exact' }, asks: 'wants to post', purpose: 'Post' },
  run: async (context, input) => {
    if (input.text === 'fail') throw new AccessError('upstream_error', 'the provider refused it');
    // The process ends before the provider gets it.
    if (input.text === 'die before') throw new Error('killed');
    posted.push(input.text);
    if (context.operationId) postedOps.set(context.operationId, input.text);
    // The provider acted, and its answer never came back.
    if (input.text === 'no answer') throw new AccessError('temporarily_unavailable', 'timed out');
    return { posted: input.text };
  },
  // The provider finds a post by the operation ID it was sent with.
  reconcile: async (context) => {
    const text = context.operationId ? postedOps.get(context.operationId) : undefined;
    return text === undefined ? null : { posted: text };
  },
});

/** Where the owner is: one device answers it, as a phone's location does. */
export const where = defineCapability<
  { id: string },
  z.ZodObject<Record<string, never>>,
  z.ZodObject<{ at: z.ZodString }>
>({
  id: 'test.where',
  toolName: 'test_where',
  kind: 'location',
  effect: 'read',
  title: 'Where',
  description: 'Where the owner is',
  input: z.object({}),
  output: z.object({ at: z.string() }),
  approval: {
    rule: { match: 'exact' },
    asks: 'wants to know where you are',
    purpose: 'Where',
    oneAccount: {
      refusal: declaredRefusal('one_location_device'),
      message: 'choose one of your location devices to answer this',
    },
  },
  run: async (context) => ({ at: context.account.subject }),
});

export const fake = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  kinds: ['calendar', 'location'],
  settings: z.object({ id: z.string() }),
  auth: {
    type: 'oauth2',
    authorizeUrl: ({ state }) => `https://provider.example/auth?state=${state}`,
    exchange: async () => ({
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date('2026-10-18T12:00:00Z'),
      scopes: [],
    }),
    refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
    identify: async () => ({ subject, label: `${subject}@provider.example` }),
  },
  capabilities: [window, search, send, post, where],
});

export const PEOPLE: Person[] = [
  { id: idOf('user', 'owner'), email: 'owner@example.com', username: 'olive', name: 'Olive' },
  { id: idOf('user', 'asker'), email: 'asker@example.com', username: 'riley', name: 'Riley' },
];
export const people: People = {
  find: async (t) =>
    PEOPLE.find((p) => p.email === t.toLowerCase() || p.username === t.toLowerCase()) ?? null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};

export let harness: Awaited<ReturnType<typeof testStorage>>;
export let storage: Storage;
export let connections: Connections;
export let permissions: Permissions;
export let vault: Vault;
export let now: Date;
export let notified: Permission[];
/** Every access event, as a further sink hears it. */
export let heard: AccessEvent[];
/** Runs while a call waits, standing in for the owner answering. */
export let duringWait: (() => Promise<void>) | null;
/** Whether the asker's assistant is still connected. */
export let connected: boolean;

/**
 * The access log with each entry stamped by the test clock, a millisecond after
 * the one before. The database's own time can give entries written in the same
 * millisecond one timestamp, and then they list in no fixed order.
 */
export function inOrder(log: AccessLogStore, clock: () => Date): AccessLogStore {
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

/**
 * The permissions over the test storage, its changes and their audit events
 * written together (`atomic`); `events` replaces parts of the event stream.
 */
export function makePermissions(
  waitMs: number,
  writeReviewMinutes?: number,
  events: Partial<AccessEventsOptions> & { atomic?: Pick<Storage, 'atomic'> } = {},
  more: Partial<Pick<PermissionsOptions, 'decisions' | 'mayHold' | 'actions'>> = {},
) {
  const registry = new ConnectorRegistry().add(fake, { id: 'x' });
  const { atomic, ...stream } = events;
  return new Permissions({
    store: storage.system.permissions,
    atomic: atomic ?? storage,
    actions: storage.system.actions,
    vault,
    access: new Access({
      events: new AccessEvents({
        accessLog: inOrder(storage.system.accessLog, () => now),
        audit: storage.system.audit,
        sinks: [{ record: async (event) => void heard.push(event) }],
        ...stream,
      }),
      registry,
      connections,
      fetch: () => Promise.reject(new Error('no network')),
      now: () => now,
    }),
    connections,
    people,
    notify: async (request) => {
      notified.push(request);
    },
    assistantActive: async () => connected,
    writeReviewMinutes,
    waitMs,
    ...more,
    now: () => now,
    sleep: async (ms) => {
      now = new Date(now.getTime() + ms);
      if (duringWait) await duringWait();
    },
  });
}

beforeEach(async () => {
  await harness.reset();
  for (const p of PEOPLE) {
    await harness.addUser(p.id, p.email);
  }
  now = new Date('2026-10-17T12:00:00Z');
  notified = [];
  heard = [];
  sent = [];
  posted = [];
  postedOps = new Map();
  duringWait = null;
  connected = true;
  const registry = new ConnectorRegistry().add(fake, { id: 'x' });
  vault = await Vault.fromKey(Vault.generateKey());
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  permissions = makePermissions(0);
});

/**
 * Connects the owner's account and allows its reads for all their agents, as
 * an account connected before D289 keeps them; `asks` leaves every tool on
 * the built-in Ask each time, as on an account connected now.
 */
export async function connect(owner: string, as: string, { asks = false } = {}) {
  subject = as;
  const url = new URL(await connections.start(idOf('user', owner), 'fake'));
  const done = await connections.complete(
    idOf('user', owner),
    'fake',
    url.searchParams.get('state')!,
    'good',
  );
  if (!asks) await permissions.keepReads([idOf('user', owner)]);
  return done;
}

export const asker = { userId: idOf('user', 'asker'), clientId: 'claude' };
export const range = { from: '2026-10-18T00:00:00.000Z', to: '2026-10-19T00:00:00.000Z' };
export const call = (overrides: Partial<CallRequest> = {}): CallRequest => ({
  caller: asker,
  target: 'olive',
  capability: 'test.window',
  input: range,
  ...overrides,
});

/** Moves the test clock. */
export function setNow(at: Date): void {
  now = at;
}

/** Uses these permissions from here on, as `makePermissions` makes them. */
export function usePermissions(made: Permissions): void {
  permissions = made;
}

/** Runs `answer` each time a call waiting for the owner checks again. */
export function whileWaiting(answer: (() => Promise<void>) | null): void {
  duringWait = answer;
}

/** Whether the asker's assistant is still connected. */
export function setConnected(value: boolean): void {
  connected = value;
}

/** Forgets the requests the owner was told about so far. */
export function clearNotified(): void {
  notified = [];
}

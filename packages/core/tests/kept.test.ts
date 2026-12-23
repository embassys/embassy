/**
 * Kept reads (D29): a read keeps its records' IDs and a digest for 10 minutes,
 * a follow reads them again by ID, and `details` opens one record in full.
 */
import { ConnectorRegistry, defineCapability, defineConnector } from '@embassys/connector-sdk';
import { idOf } from '@embassys/storage';
import type { Id, Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  Access,
  Connections,
  EACH_TIME_MS,
  KEEP_MS,
  ownerGrant,
  Permissions,
  Vault,
  type CallRequest,
  type People,
  type RunResult,
} from '../src/index.ts';
import type { Permission } from '@embassys/storage';

let subject = 'acct-1';

interface Message {
  id: string;
  at: string;
  subject: string;
  body: string;
  /** Its one attachment's text, and the size the provider lists for it. */
  file?: { text: string; size?: number };
}
/** Each account's mailbox, by subject (account). */
let mailboxes: Record<string, Message[]>;
/** How many searches the provider has been asked. */
let searched = 0;
/** The first this many messages of a search come with their body, as Gmail's first five do. */
const BODIES = 2;
/** The record fields the result keeps out of sight, as a busy calendar read hides its IDs. */
let hidden: string[] = [];

const message = z.object({
  id: z.string(),
  at: z.string(),
  subject: z.string(),
  body_text: z.string().optional(),
});
const output = z.object({ messages: z.array(message), next: z.string().nullable() });
const listed = (m: Message, full: boolean) => ({
  id: m.id,
  at: m.at,
  subject: m.subject,
  ...(full ? { body_text: m.body } : {}),
});

const mail = defineCapability<
  { id: string },
  z.ZodObject<{
    query: z.ZodString;
    cursor: z.ZodOptional<z.ZodString>;
    open: z.ZodOptional<z.ZodString>;
  }>,
  typeof output
>({
  id: 'test.mail',
  toolName: 'test_mail',
  kind: 'email',
  effect: 'read',
  title: 'Mail',
  description: 'Searches mail',
  input: z.object({
    query: z.string(),
    cursor: z.string().optional(),
    open: z.string().optional(),
  }),
  output,
  list: {
    records: 'messages',
    orderBy: 'at',
    descending: true,
    cursor: { input: 'cursor', output: 'next' },
    hidden: () => hidden,
  },
  approval: {
    rule: { match: 'exact', ignore: ['cursor', 'open'] },
    asks: 'wants to search your email',
    purpose: 'Find your emails',
  },
  run: async (context, input) => {
    searched++;
    return {
      messages: (mailboxes[context.account.subject] ?? [])
        .filter((m) => m.subject.includes(input.query))
        .map((m, i) => listed(m, i < BODIES)),
      next: input.cursor ? null : 'page-2',
    };
  },
  keep: {
    opens: 'open',
    recall: async (context, _input, kept) => ({
      messages: kept.ids.flatMap((id) => {
        const m = (mailboxes[context.account.subject] ?? []).find((x) => x.id === id);
        return m ? [listed(m, kept.full.includes(id))] : [];
      }),
      next: null,
    }),
    full: (record) => typeof record.body_text === 'string',
    details: {
      fields: ['body_text'],
      open: async (context, _input, id) => {
        const m = (mailboxes[context.account.subject] ?? []).find((x) => x.id === id);
        if (!m) throw new Error('gone');
        return listed(m, true);
      },
    },
    files: {
      read: async (context, _input, id, index) => {
        const m = (mailboxes[context.account.subject] ?? []).find((x) => x.id === id);
        if (!m) throw new Error('gone');
        const content = new TextEncoder().encode(m.file?.text ?? '');
        return {
          record: listed(m, true),
          file:
            m.file && index === 0
              ? {
                  filename: `${id}.txt`,
                  mimeType: 'text/plain',
                  size: m.file.size ?? content.length,
                  content: async () => new Uint8Array(content),
                }
              : null,
        };
      },
    },
  },
});

/**
 * The capability as one connector runs it: its records' code refuses another
 * connector's account (`other-…`), as Google Calendar's code given an Outlook
 * account's token failed (2026-11-16).
 */
function runBy(other: boolean): typeof mail {
  const keep = mail.keep!;
  const check = (context: { account: { subject: string } }) => {
    if (context.account.subject.startsWith('other-') !== other)
      throw new Error('another connector’s account');
  };
  return {
    ...mail,
    keep: {
      ...keep,
      recall: async (context, input, kept) => (check(context), keep.recall(context, input, kept)),
      details: {
        ...keep.details!,
        open: async (context, input, id) => (
          check(context),
          keep.details!.open(context, input, id)
        ),
      },
      files: {
        read: async (context, input, id, index) => (
          check(context),
          keep.files!.read(context, input, id, index)
        ),
      },
    },
  };
}

const fake = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  kinds: ['email'],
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
  capabilities: [runBy(false)],
});
/** Another provider serving the same capability, as Outlook Calendar serves Google Calendar's. */
const other = defineConnector({
  ...fake,
  id: 'other',
  displayName: 'Other',
  capabilities: [runBy(true)],
});

const PEOPLE = [
  { id: idOf('user', 'owner'), email: 'owner@example.com', username: 'olive', name: 'Olive' },
  { id: idOf('user', 'asker'), email: 'asker@example.com', username: 'riley', name: 'Riley' },
];
const people: People = {
  find: async (t) =>
    PEOPLE.find((p) => p.email === t.toLowerCase() || p.username === t.toLowerCase()) ?? null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let connections: Connections;
let permissions: Permissions;
let access: Access;
let now: Date;

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  for (const p of PEOPLE) await harness.addUser(p.id, p.email);
  now = new Date('2026-10-17T12:00:00Z');
  hidden = [];
  mailboxes = {
    'acct-1': [
      { id: 'a1', at: '2026-10-17T10:00:00Z', subject: 'trip plan', body: 'Body a1' },
      { id: 'a2', at: '2026-10-15T10:00:00Z', subject: 'trip tickets', body: 'Body a2' },
      { id: 'a3', at: '2026-10-13T10:00:00Z', subject: 'trip hotel', body: 'Body a3' },
    ],
    'acct-2': [
      { id: 'b1', at: '2026-10-16T10:00:00Z', subject: 'trip notes', body: 'Body b1' },
      { id: 'b2', at: '2026-10-14T10:00:00Z', subject: 'trip map', body: 'Body b2' },
      { id: 'b3', at: '2026-10-12T10:00:00Z', subject: 'trip bill', body: 'Body b3' },
    ],
  };
  await build(new ConnectorRegistry().add(fake, { id: 'x' }));
});

/** The services over `registry`, as the server makes them. */
async function build(registry: ConnectorRegistry) {
  const vault = await Vault.fromKey(Vault.generateKey());
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  access = new Access({
    log: storage.system.accessLog,
    registry,
    connections,
    executions: storage.system.executions,
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
    audit: storage.system.audit,
    templateOf: (capability) => `${capability}@1`,
  });
  permissions = new Permissions({
    store: storage.system.permissions,
    actions: storage.system.actions,
    executions: storage.system.executions,
    vault,
    access,
    connections,
    people,
    waitMs: 0,
    now: () => now,
  });
}

/**
 * Connects the owner's account and allows its reads for all their agents, as
 * an account connected before D289 keeps them; `asks` leaves every tool on
 * the built-in Ask each time, as on an account connected now.
 */
async function connect(owner: string, as: string, connector = 'fake', { asks = false } = {}) {
  subject = as;
  const url = new URL(await connections.start(idOf('user', owner), connector));
  const done = await connections.complete(
    idOf('user', owner),
    connector,
    url.searchParams.get('state')!,
    'good',
  );
  if (!asks) await permissions.keepReads([idOf('user', owner)]);
  return done;
}

const asker = { userId: idOf('user', 'asker'), clientId: 'claude' };
const call = (overrides: Partial<CallRequest> = {}): CallRequest => ({
  caller: asker,
  target: 'olive',
  capability: 'test.mail',
  input: { query: 'trip' },
  ...overrides,
});

/** The asker reads once under a one-time permission the owner approved. */
/** The owner's own Claude, which Ask each time and Blocked apply to (D263). */
const me = { userId: idOf('user', 'owner'), clientId: 'claude' };
const mine = (overrides: Partial<CallRequest> = {}) =>
  call({ caller: me, target: undefined, ...overrides });

/**
 * Sets the owner's Claude to `state` on the read on every account they
 * have, after one read made their own permission for it; its ID.
 */
async function ownWith(state: 'ask' | 'blocked'): Promise<Id<'permission'>> {
  const ran = (await permissions.call(mine())) as { permission: { id: Id<'permission'> } };
  for (const account of await storage.system.connections.list(me.userId))
    await storage.system.permissions.setToolSetting(
      { userId: me.userId, clientId: me.clientId, connectionId: account.id, tool: 'test.mail' },
      state,
      now,
    );
  return ran.permission.id;
}

async function readOnce() {
  const asked = (await permissions.call(call())) as { request: { id: string } };
  await permissions.approve(idOf('user', 'owner'), idOf('permission', asked.request.id), {
    expiry: { mode: 'once' },
  });
  const read = await permissions.call(call());
  expect(read.status).toBe('succeeded');
  return { requestId: asked.request.id, result: (read as { result: RunResult }).result };
}

/**
 * The same read as `expected`, with its next cursor sealed again: a follow
 * releases the same records and a cursor that continues the same way.
 */
const sameRead = (result: RunResult, expected: RunResult) =>
  expect(result.output).toEqual({ ...(expected.output as object), next: expect.any(String) });

const subjects = (result: RunResult) =>
  ((result.output as { messages: { subject: string }[] }).messages ?? []).map((m) => m.subject);

describe('kept reads', () => {
  test('a read keeps its records by ID, never their content', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    expect(result.execution).toMatchObject({
      expiresAt: new Date(now.getTime() + KEEP_MS),
      details: ['loaded', 'loaded', 'deferred'],
    });
    const kept = await storage.system.executions.get(result.execution!.id);
    expect(kept).toMatchObject({
      holderId: idOf('user', 'asker'),
      clientId: 'claude',
      parentId: null,
    });
    expect(kept!.kept!.parts[0]).toMatchObject({ ids: ['a1', 'a2', 'a3'], full: ['a1', 'a2'] });
    // The inputs are kept to read again with; what the provider returned is not.
    const stored = JSON.stringify(kept);
    for (const text of ['plan', 'tickets', 'Body']) expect(stored).not.toContain(text);
  });

  test('following the request returns the same read without using it again', async () => {
    await connect('owner', 'acct-1');
    const { requestId, result } = await readOnce();
    const logged = (await storage.system.accessLog.list(idOf('user', 'owner'))).length;
    const followed = await permissions.call(call({ requestId }));
    expect(followed).toMatchObject({ status: 'succeeded' });
    const again = (followed as { result: RunResult }).result;
    sameRead(again, result);
    expect(again.execution?.id).toBe(result.execution!.id);
    // Released again, not read again: Activity shows the read once.
    expect(await storage.system.accessLog.list(idOf('user', 'owner'))).toHaveLength(logged);
    // The follow's cursor continues the read, for this assistant only.
    const cursor = (again.output as { next: string }).next;
    expect(await permissions.call(call({ input: { query: 'trip', cursor } }))).toMatchObject({
      status: 'succeeded',
    });
    await expect(
      permissions.call(
        call({
          input: { query: 'trip', cursor },
          caller: { userId: idOf('user', 'asker'), clientId: 'chatgpt' },
        }),
      ),
    ).rejects.toMatchObject({ reason: 'cursor_mismatch:credential' });
    // A new call without request_id is a new read, which the one use already spent.
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting' });
    // Another assistant of the same person follows nothing of this one's.
    expect(
      await permissions.call(
        call({ requestId, caller: { userId: idOf('user', 'asker'), clientId: 'chatgpt' } }),
      ),
    ).toMatchObject({ status: 'permission_inactive' });
  });

  test('a hidden ID is kept and followed by, but never shown', async () => {
    hidden = ['id'];
    await connect('owner', 'acct-1');
    const { requestId, result } = await readOnce();
    const shown = (result.output as { messages: Record<string, unknown>[] }).messages;
    expect(shown.map((m) => m.subject)).toEqual(['trip plan', 'trip tickets', 'trip hotel']);
    for (const m of shown) expect(m).not.toHaveProperty('id');
    const kept = await storage.system.executions.get(result.execution!.id);
    expect(kept!.kept!.parts[0]).toMatchObject({ ids: ['a1', 'a2', 'a3'] });
    const followed = (await permissions.call(call({ requestId }))) as { result: RunResult };
    sameRead(followed.result, result);
  });

  test('a follow is refused when the records changed', async () => {
    await connect('owner', 'acct-1');
    const { requestId } = await readOnce();
    mailboxes['acct-1']![1]!.subject = 'trip tickets (edited)';
    await expect(permissions.call(call({ requestId }))).rejects.toMatchObject({
      reason: 'review_content_changed',
    });
  });

  test('after 10 minutes a follow says the result expired, and reads nothing', async () => {
    await connect('owner', 'acct-1');
    const { requestId } = await readOnce();
    now = new Date(now.getTime() + KEEP_MS);
    expect(await permissions.call(call({ requestId }))).toMatchObject({
      status: 'result_expired',
    });
    // Once the job cleared its IDs, the same.
    await storage.system.cleanup.sweep(now, 100);
    expect(await permissions.call(call({ requestId }))).toMatchObject({
      status: 'result_expired',
    });
  });

  test('a revoked permission releases nothing more', async () => {
    await connect('owner', 'acct-1');
    const { requestId, result } = await readOnce();
    // Spent once it was used, so ended by the store, as revoking a live one does.
    await storage.system.permissions.revoke(
      idOf('permission', requestId),
      idOf('user', 'owner'),
      now,
      null,
    );
    expect(await permissions.call(call({ requestId }))).toMatchObject({
      status: 'permission_inactive',
    });
    expect(await permissions.details(asker, result.execution!.id, 2)).toMatchObject({
      outcome: { status: 'permission_inactive' },
    });
  });

  test('an assistant hears how its read goes only while it could read it again', async () => {
    await connect('owner', 'acct-1');
    const { requestId, result } = await readOnce();
    const read = (await storage.system.executions.get(result.execution!.id))!;
    expect(await permissions.follows(asker, { read })).toBe(true);
    // Not someone else's read.
    expect(
      await permissions.follows({ userId: idOf('user', 'owner'), clientId: 'claude' }, { read }),
    ).toBe(false);
    // Not while the account needs reconnecting.
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    await storage.system.connections.setStatus(row!.id, 'reconnect_required');
    expect(await permissions.follows(asker, { read })).toBe(false);
    await storage.system.connections.setStatus(row!.id, 'active');
    expect(await permissions.follows(asker, { read })).toBe(true);
    // Not once the permission ends.
    await storage.system.permissions.revoke(
      idOf('permission', requestId),
      idOf('user', 'owner'),
      now,
      null,
    );
    expect(await permissions.follows(asker, { read })).toBe(false);
  });

  test('your own reads are kept too, for opening records', async () => {
    await connect('owner', 'acct-1');
    const own = await permissions.call(
      call({ caller: { userId: idOf('user', 'owner'), clientId: 'c' } }),
    );
    const id = (own as { result: RunResult; permission: { id: string } }).result.execution!.id;
    const permissionId = (own as { permission: { id: string } }).permission.id;
    // Under the permission your own data is held as (own-agent access, D42).
    expect(await storage.system.executions.get(id)).toMatchObject({ permissionId });
    const { outcome } = await permissions.details(
      { userId: idOf('user', 'owner'), clientId: 'c' },
      id,
      2,
    );
    expect(outcome).toMatchObject({ status: 'succeeded', permission: { id: permissionId } });
  });
});

describe('record details', () => {
  test('opens a deferred record in full, once', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    const parent = result.execution!.id;
    const { capability, outcome } = await permissions.details(asker, parent, 2);
    expect(capability).toBe('test.mail');
    const opened = (outcome as { result: RunResult }).result;
    expect(opened.output).toMatchObject({
      messages: [{ id: 'a3', body_text: 'Body a3', account_id: expect.any(String) }],
    });
    expect(opened.execution!.id).not.toBe(parent);
    expect(opened.execution!.expiresAt).toEqual(result.execution!.expiresAt);
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log[0]).toMatchObject({ requesterId: idOf('user', 'asker'), outcome: 'ok', records: 1 });
    // Opening it again is the same opened record.
    const again = await permissions.details(asker, parent, 2);
    expect((again.outcome as { result: RunResult }).result.execution!.id).toBe(
      opened.execution!.id,
    );
    expect(await storage.system.accessLog.list(idOf('user', 'owner'))).toHaveLength(log.length);
  });

  test('a record the read returned in full returns the read', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    const { outcome } = await permissions.details(asker, result.execution!.id, 0);
    expect((outcome as { result: RunResult }).result.execution!.id).toBe(result.execution!.id);
  });

  test('refuses another assistant, an index past the end, a changed record and a gone read', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    const id = result.execution!.id;
    await expect(
      permissions.details({ userId: idOf('user', 'asker'), clientId: 'chatgpt' }, id, 2),
    ).rejects.toMatchObject({ reason: 'execution_not_found' });
    await expect(
      permissions.details(asker, idOf('execution', crypto.randomUUID()), 2),
    ).rejects.toMatchObject({
      reason: 'execution_not_found',
    });
    await expect(permissions.details(asker, id, 3)).rejects.toMatchObject({
      reason: 'record_not_found',
    });
    mailboxes['acct-1']![2]!.subject = 'something else';
    await expect(permissions.details(asker, id, 2)).rejects.toMatchObject({
      reason: 'review_content_changed',
    });
    mailboxes['acct-1']![2]!.subject = 'trip hotel';
    now = new Date(now.getTime() + KEEP_MS);
    await expect(permissions.details(asker, id, 2)).rejects.toMatchObject({
      reason: 'result_unavailable',
    });
  });

  test('an index on a merged read opens the record from its own account', async () => {
    await connect('owner', 'acct-1');
    await connect('owner', 'acct-2');
    const own = { userId: idOf('user', 'owner'), clientId: 'c' };
    const read = (await permissions.call(call({ caller: own }))) as { result: RunResult };
    // Newest first across both accounts; each account's first two came in full.
    expect(subjects(read.result)).toEqual([
      'trip plan',
      'trip notes',
      'trip tickets',
      'trip map',
      'trip hotel',
      'trip bill',
    ]);
    expect(read.result.execution!.details).toEqual([
      'loaded',
      'loaded',
      'loaded',
      'loaded',
      'deferred',
      'deferred',
    ]);
    const { outcome } = await permissions.details(own, read.result.execution!.id, 5);
    expect((outcome as { result: RunResult }).result.output).toMatchObject({
      messages: [{ id: 'b3', body_text: 'Body b3', account: 'acct-2@provider.example' }],
    });
    // Following that read again merges the same way.
    const kept = await storage.system.executions.get(read.result.execution!.id);
    expect(kept!.kept!.order).toEqual([
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [0, 2],
      [1, 2],
    ]);
  });

  test('another tool reads a kept record again through the same checks', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    const { read, permission, grant } = await permissions.keptRead(asker, result.execution!.id);
    expect(permission).not.toBeNull();
    const { value, account } = await access.onRecord(
      grant!,
      read,
      1,
      { actor: 'claude' },
      async (_context, id) => ({ ...listedOf(id), body_text: 'anything' }),
    );
    expect(value.id).toBe('a2');
    expect(account.label).toBe('acct-1@provider.example');
    expect(await access.matches(read, 1, value)).toBe(true);
    expect(await access.matches(read, 1, { ...value, subject: 'changed' })).toBe(false);
    // Read again only under the grant it ran under: the permission's, never another.
    const [latest] = await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 1 });
    expect(latest).toMatchObject({ permissionId: permission!.id, requesterId: 'asker' });
    await expect(access.recall(ownerGrant({ userId: read.ownerId }), read)).rejects.toThrow(
      'a kept read is read again only under the grant it ran under',
    );
  });
});

function listedOf(id: string) {
  const m = Object.values(mailboxes)
    .flat()
    .find((x) => x.id === id)!;
  return { id: m.id, at: m.at, subject: m.subject };
}

describe('opening a record named by its ID', () => {
  const open = (id: string, overrides: Partial<CallRequest> = {}) =>
    call({ input: { query: 'trip', open: id }, ...overrides });
  const opened = (outcome: unknown) =>
    (outcome as { result: RunResult }).result.output as { messages: Record<string, unknown>[] };

  test('opens from a kept listing, without asking or using the permission again', async () => {
    await connect('owner', 'acct-1');
    const { result } = await readOnce();
    const first = await permissions.call(open('a3'));
    expect(first).toMatchObject({ status: 'succeeded' });
    expect(opened(first).messages).toEqual([
      expect.objectContaining({ id: 'a3', body_text: 'Body a3' }),
    ]);
    // The one use went on the listing; opening it again returns the same record.
    const again = await permissions.call(open('a3'));
    expect((again as { result: RunResult }).result.execution!.id).toBe(
      (first as { result: RunResult }).result.execution!.id,
    );
    const kept = await storage.system.executions.get(
      (first as { result: RunResult }).result.execution!.id,
    );
    expect(kept).toMatchObject({ parentId: result.execution!.id, recordIndex: 2 });
  });

  test('without a kept listing, reads the listing as any read, then opens from it', async () => {
    await connect('owner', 'acct-1');
    const asked = await permissions.call(open('a3'));
    expect(asked).toMatchObject({ status: 'waiting' });
    const { request } = asked as { request: { id: string; terms: unknown } };
    // What the owner approves is the search, not the record.
    expect(request.terms).toEqual({ inputs: { query: 'trip' } });
    await permissions.approve(idOf('user', 'owner'), idOf('permission', request.id), {
      expiry: { mode: 'once' },
    });
    const done = await permissions.call(open('a3'));
    expect(opened(done).messages).toEqual([
      expect.objectContaining({ id: 'a3', body_text: 'Body a3' }),
    ]);
    // That read spent the one use.
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting' });
  });

  test('a record the listing does not have is refused', async () => {
    await connect('owner', 'acct-1');
    const own = { caller: { userId: idOf('user', 'owner'), clientId: 'c' } };
    await expect(permissions.call(open('zzz', own))).rejects.toMatchObject({
      reason: 'not_listed',
      detail: 'open',
    });
  });
});

describe('attachment downloads', () => {
  const me = { userId: idOf('user', 'owner'), clientId: 'c' };
  async function ownRead() {
    await connect('owner', 'acct-1');
    mailboxes['acct-1']![0]!.file = { text: 'hello file' };
    const own = await permissions.call(call({ caller: me }));
    return (own as { result: RunResult }).result.execution!.id;
  }

  test('your own assistant gets a link that works for a minute', async () => {
    const id = await ownRead();
    const outcome = await permissions.attachment(me, id, 0, 0);
    expect(outcome).toMatchObject({
      status: 'succeeded',
      executionId: id,
      file: { filename: 'a1.txt', mediaType: 'text/plain', sizeBytes: 10 },
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const { token } = outcome as { token: string };
    const file = await permissions.download(id, token);
    expect(new TextDecoder().decode(file.content)).toBe('hello file');
    // Making the link reads the record; handing the file over is a `download`.
    const logged = await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 2 });
    const download = logged.find((e) => e.action === 'download');
    const link = logged.find((e) => e.action !== 'download');
    expect(download).toMatchObject({
      outcome: 'ok',
      action: 'download',
      fields: ['attachment'],
      records: 1,
      bytes: 10,
    });
    expect(link).toMatchObject({ outcome: 'ok', action: 'query', records: 1 });
    // The link names this read only, and lasts a minute.
    await expect(
      permissions.download(idOf('execution', crypto.randomUUID()), token),
    ).rejects.toMatchObject({
      reason: 'download_invalid',
    });
    await expect(permissions.download(id, 'v1.forged.token')).rejects.toMatchObject({
      reason: 'download_invalid',
    });
    now = new Date(now.getTime() + 61_000);
    await expect(permissions.download(id, token)).rejects.toMatchObject({
      reason: 'download_expired',
    });
  });

  test('a file changed since the link was made is not handed over', async () => {
    const id = await ownRead();
    const { token } = (await permissions.attachment(me, id, 0, 0)) as { token: string };
    mailboxes['acct-1']![0]!.file = { text: 'other file' };
    await expect(permissions.download(id, token)).rejects.toMatchObject({
      reason: 'review_content_changed',
    });
  });

  test('refuses an attachment that is not there or too large', async () => {
    const id = await ownRead();
    await expect(permissions.attachment(me, id, 0, 1)).rejects.toMatchObject({
      reason: 'attachment_not_found',
    });
    await expect(permissions.attachment(me, id, 1, 0)).rejects.toMatchObject({
      reason: 'attachment_not_found',
    });
    mailboxes['acct-1']![0]!.file = { text: 'x', size: 10 * 1024 * 1024 + 1 };
    await expect(permissions.attachment(me, id, 0, 0)).rejects.toMatchObject({
      reason: 'attachment_too_large',
    });
  });

  test('download checks optional caller binding and maxBytes cap and returns sha256 (D282)', async () => {
    const id = await ownRead();
    const outcome = await permissions.attachment(me, id, 0, 0);
    if (outcome.status !== 'succeeded') throw new Error('expected succeeded');
    expect(outcome.file.sha256).toMatch(/^[0-9a-f]{64}$/);
    const ok = await permissions.download(id, outcome.token, {
      caller: { userId: me.userId, clientId: me.clientId },
      maxBytes: 10,
    });
    expect(ok.sha256).toBe(outcome.file.sha256);
    expect(new TextDecoder().decode(ok.content)).toBe('hello file');
    // Different user or different assistant client is refused when caller binding is checked.
    await expect(
      permissions.download(id, outcome.token, {
        caller: { userId: idOf('user', 'asker'), clientId: me.clientId },
      }),
    ).rejects.toMatchObject({ reason: 'download_invalid' });
    await expect(
      permissions.download(id, outcome.token, {
        caller: { userId: me.userId, clientId: 'other-client' },
      }),
    ).rejects.toMatchObject({ reason: 'download_invalid' });
    // Files above maxBytes are refused before recording a successful download event.
    const before = (
      await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 20 })
    ).filter((e) => e.action === 'download' && e.outcome === 'ok').length;
    await expect(permissions.download(id, outcome.token, { maxBytes: 9 })).rejects.toMatchObject({
      reason: 'download_too_large',
    });
    // Even if provider metadata understates size, actual byteLength above maxBytes is refused.
    mailboxes['acct-1']![0]!.file = { text: 'hello file', size: 5 };
    await expect(permissions.download(id, outcome.token, { maxBytes: 9 })).rejects.toMatchObject({
      reason: 'download_too_large',
    });
    const after = (
      await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 20 })
    ).filter((e) => e.action === 'download' && e.outcome === 'ok').length;
    expect(after).toBe(before);
  });

  test("someone else's assistant needs a permission that includes attachments", async () => {
    await connect('owner', 'acct-1');
    mailboxes['acct-1']![0]!.file = { text: 'hello file' };
    const { result } = await readOnce();
    await expect(permissions.attachment(asker, result.execution!.id, 0, 0)).rejects.toMatchObject({
      reason: 'attachment_downloads_not_shared',
    });
    await expect(
      permissions.attachment(
        { userId: idOf('user', 'asker'), clientId: 'other' },
        result.execution!.id,
        0,
        0,
      ),
    ).rejects.toMatchObject({ reason: 'execution_not_found' });
  });
  test('the owner may let the permission download them, and it still covers the same read', async () => {
    await connect('owner', 'acct-1');
    mailboxes['acct-1']![0]!.file = { text: 'hello file' };
    const asked = (await permissions.call(call())) as { request: { id: string } };
    await permissions.approve(idOf('user', 'owner'), idOf('permission', asked.request.id), {
      attachmentDownloads: true,
    });
    for (const _ of [1, 2]) {
      const read = await permissions.call(call());
      expect(read.status).toBe('succeeded');
      const id = (read as { result: RunResult }).result.execution!.id;
      const { token } = (await permissions.attachment(asker, id, 0, 0)) as { token: string };
      const file = await permissions.download(id, token);
      expect(new TextDecoder().decode(file.content)).toBe('hello file');
    }
  });
});

describe('parts the owner leaves out', () => {
  async function approvedWithout() {
    await connect('owner', 'acct-1');
    mailboxes['acct-1']![0]!.file = { text: 'hello file' };
    const asked = (await permissions.call(call())) as { request: { id: string } };
    // By `returned_fields` names: the subject, but no body and no attachments.
    await permissions.approve(idOf('user', 'owner'), idOf('permission', asked.request.id), {
      attachmentDownloads: true,
      returnedFields: ['id', 'subject'],
    });
    const read = await permissions.call(call());
    expect(read.status).toBe('succeeded');
    return { requestId: asked.request.id, result: (read as { result: RunResult }).result };
  }

  test('are not in the read, its follow or a record opened from it', async () => {
    const { requestId, result } = await approvedWithout();
    const messages = (result.output as { messages: Record<string, unknown>[] }).messages;
    expect(messages.map((m) => m.subject)).toContain('trip hotel');
    expect(messages.some((m) => 'body_text' in m)).toBe(false);
    const followed = await permissions.call(call({ requestId }));
    expect(followed).toMatchObject({ status: 'succeeded' });
    expect(JSON.stringify((followed as { result: RunResult }).result.output)).not.toContain('Body');
    const { outcome } = await permissions.details(asker, result.execution!.id, 2);
    const opened = (outcome as { result: RunResult }).result;
    expect(opened.output).toMatchObject({ messages: [{ id: 'a3', subject: 'trip hotel' }] });
    expect(JSON.stringify(opened.output)).not.toContain('Body a3');
  });

  test('attachments left out are never downloaded, whatever else it allows', async () => {
    const { result } = await approvedWithout();
    await expect(permissions.attachment(asker, result.execution!.id, 0, 0)).rejects.toMatchObject({
      reason: 'attachment_downloads_not_shared',
    });
  });
});

describe('the audit trail', () => {
  const events = async (id: string) =>
    (await storage.system.audit.list({ subjectType: 'execution', subjectId: id, limit: 10 }))
      .reverse()
      .map((e) => [e.action, e.actorId, (e.after as { status: string }).status]);

  test('a read, a record opened from it and its decisions, with the client API names', async () => {
    await connect('owner', 'acct-1');
    const { requestId, result } = await readOnce();
    const read = result.execution!.id;
    expect(await events(read)).toEqual([['execution.succeeded', 'asker', 'succeeded']]);
    const [event] = await storage.system.audit.list({ subjectId: read, limit: 1 });
    expect(event).toMatchObject({
      actorType: 'user',
      before: null,
      after: {
        template: 'test.mail@1',
        owner_user_id: 'owner',
        permission_id: requestId,
        connector_ids: [expect.any(String)],
      },
    });
    // Nothing of what was read is in it.
    expect(JSON.stringify(event)).not.toContain('trip');
    const opened = await permissions.details(asker, read, 2);
    const openedId = (opened.outcome as { result: RunResult }).result.execution!.id;
    expect(await events(openedId)).toEqual([['execution.succeeded', 'asker', 'succeeded']]);
    // Following it again writes nothing more.
    await permissions.call(call({ requestId }));
    expect(await events(read)).toHaveLength(1);
  });

  test('a read asked of the holder first, and their answer (D267)', async () => {
    await connect('owner', 'acct-1');
    await ownWith('ask');
    const refused = (await permissions.call(mine())) as { request: { id: Id<'permission'> } };
    await permissions.deny(me.userId, refused.request.id);
    const requestEvents = async (id: string) =>
      (await storage.system.audit.list({ subjectType: 'permission', subjectId: id, limit: 10 }))
        .reverse()
        .map((e) => [e.action, e.actorId, (e.after as { status: string }).status]);
    expect(await requestEvents(refused.request.id)).toEqual([
      ['permission.requested', 'owner', 'pending'],
      ['permission.denied', 'owner', 'denied'],
    ]);
    // Asking anew asks again; approved, the read runs and is a read like any other.
    const asked = (await permissions.call(mine())) as { request: { id: Id<'permission'> } };
    await permissions.approve(me.userId, asked.request.id, {});
    const read = await permissions.call(mine({ requestId: asked.request.id }));
    const executionId = (read as { result: RunResult }).result.execution!.id;
    expect(await events(executionId)).toEqual([['execution.succeeded', 'owner', 'succeeded']]);
  });

  test('an attachment handed over names the read and the attachment', async () => {
    await connect('owner', 'acct-1');
    mailboxes['acct-1']![0]!.file = { text: 'hello file' };
    const me = { userId: idOf('user', 'owner'), clientId: 'c' };
    const own = await permissions.call(call({ caller: me }));
    const id = (own as { result: RunResult }).result.execution!.id;
    const { token } = (await permissions.attachment(me, id, 0, 0)) as { token: string };
    await permissions.download(id, token);
    const [event] = await storage.system.audit.list({
      subjectId: id,
      action: 'execution.attachment_downloaded',
      limit: 1,
    });
    expect(event).toMatchObject({
      actorId: 'owner',
      after: { status: 'succeeded', record_index: 0, attachment_index: 0 },
    });
  });
});

describe('Ask each time on a read (D263, D267)', () => {
  /** The owner's own permission for the read, with their Claude set to `state` (D263). */
  async function approvedWith(state: 'ask' | 'blocked') {
    await connect('owner', 'acct-1');
    return ownWith(state);
  }

  /** The request a call made the holder answer first (D267). */
  const requestOf = (outcome: unknown) =>
    (outcome as { request: { id: Id<'permission'> } }).request.id;
  /** The holder approves it, choosing an end that does not apply to it. */
  const approveFirst = async (id: Id<'permission'>) =>
    permissions.approve(me.userId, id, { expiry: { mode: 'forever' } });

  test('on an account connected now, the first read asks before anything is read (D289)', async () => {
    await connect('owner', 'acct-1', 'fake', { asks: true });
    expect(await storage.system.permissions.toolSettings(me.userId)).toEqual([]);
    const before = searched;
    const asked = await permissions.call(mine());
    expect(asked).toMatchObject({ status: 'waiting', created: true });
    expect(searched).toBe(before);
    expect(await permissions.heldReads(me.userId)).toEqual([]);
    await approveFirst(requestOf(asked));
    expect(await permissions.call(mine({ requestId: requestOf(asked) }))).toMatchObject({
      status: 'succeeded',
    });
    expect(searched).toBeGreaterThan(before);
  });

  test('the holder is asked before anything is read, and approving runs that read (D267)', async () => {
    const id = await approvedWith('ask');
    const before = searched;
    const asked = await permissions.call(mine());
    expect(asked).toMatchObject({ status: 'waiting', created: true });
    const requestId = requestOf(asked);
    expect(requestId).not.toBe(id);
    // Nothing was read, kept or held for them.
    expect(searched).toBe(before);
    expect(await permissions.heldReads(me.userId)).toEqual([]);
    expect(await storage.system.permissions.get(requestId)).toMatchObject({
      status: 'pending',
      holderId: me.userId,
      terms: { each_time: true },
    });
    // Asking again, or following it, joins it and still reads nothing.
    expect(await permissions.call(mine())).toMatchObject({
      status: 'waiting',
      created: false,
      request: { id: requestId },
    });
    expect(await permissions.call(mine({ requestId }))).toMatchObject({ status: 'waiting' });
    expect(searched).toBe(before);

    // Whatever end is chosen, it covers that read for an hour, with nothing to check after.
    await approveFirst(requestId);
    const approved = (await storage.system.permissions.get(requestId))!;
    expect(approved.validUntil!.getTime() - now.getTime()).toBe(EACH_TIME_MS);
    expect(approved.terms.before_release).toBeUndefined();
    const released = await permissions.call(mine({ requestId }));
    expect(released).toMatchObject({ status: 'succeeded', permission: { id: requestId } });
    const result = (released as { result: RunResult }).result;
    expect(subjects(result)).toEqual(['trip plan', 'trip tickets', 'trip hotel']);
    expect(searched).toBe(before + 1);
    // Its records open, and its next page reads, without asking again.
    expect((await permissions.details(me, result.execution!.id, 2)).outcome).toMatchObject({
      status: 'succeeded',
    });
    const cursor = (result.output as { next: string }).next;
    expect(await permissions.call(mine({ input: { query: 'trip', cursor } }))).toMatchObject({
      status: 'succeeded',
    });
    // Another search asks again; another assistant of the holder's is not held.
    expect(await permissions.call(mine({ input: { query: 'hotel' } }))).toMatchObject({
      status: 'waiting',
      created: true,
    });
    expect(
      await permissions.call(mine({ caller: { userId: me.userId, clientId: 'chatgpt' } })),
    ).toMatchObject({ status: 'succeeded' });
    // An hour on, the same read asks again.
    now = new Date(now.getTime() + EACH_TIME_MS);
    expect(await permissions.call(mine())).toMatchObject({ status: 'waiting', created: true });
  });

  test('a read the holder declined is never read; asking anew asks again', async () => {
    await approvedWith('ask');
    const before = searched;
    const requestId = requestOf(await permissions.call(mine()));
    await permissions.deny(me.userId, requestId);
    expect(await permissions.call(mine({ requestId }))).toMatchObject({ status: 'declined' });
    const again = await permissions.call(mine());
    expect(again).toMatchObject({ status: 'waiting', created: true });
    expect(requestOf(again)).not.toBe(requestId);
    expect(searched).toBe(before);
  });

  test('a read asked first is a use in Activity once it runs, never while it waits or after a refusal (D255)', async () => {
    await approvedWith('ask');
    const uses = async () =>
      (await storage.system.accessLog.page({ ownerId: idOf('user', 'owner'), limit: 20 })).filter(
        (entry) => entry.outcome === 'ok',
      );
    const before = (await uses()).length;
    const refused = requestOf(await permissions.call(mine()));
    expect(await uses()).toHaveLength(before);
    await permissions.deny(me.userId, refused);
    expect(await uses()).toHaveLength(before);

    const asked = requestOf(await permissions.call(mine()));
    await approveFirst(asked);
    expect(await uses()).toHaveLength(before);
    expect(await permissions.call(mine({ requestId: asked }))).toMatchObject({
      status: 'succeeded',
    });
    const given = await uses();
    expect(given).toHaveLength(before + 1);
    expect(given[0]).toMatchObject({
      requesterId: me.userId,
      permissionId: asked,
      records: 3,
      action: 'query',
    });
  });

  test('a blocked assistant is refused, and the owner is not asked again', async () => {
    const id = await approvedWith('blocked');
    const before = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
    expect(await permissions.call(mine())).toMatchObject({
      status: 'assistant_blocked',
      request: { id },
    });
    expect(await storage.system.permissions.list({ ownerId: idOf('user', 'owner') })).toEqual(
      before,
    );
    // Only the read before it was set is a use.
    expect((await storage.system.permissions.get(idOf('permission', id)))!.uses).toBe(1);
    // The holder's other assistants still use it.
    expect(
      await permissions.call(mine({ caller: { userId: me.userId, clientId: 'chatgpt' } })),
    ).toMatchObject({ status: 'succeeded', permission: { id } });
  });
});

describe('your own data, per account (D263)', () => {
  const setOn = (connectionId: Id<'connection'>, state: 'allowed' | 'ask' | 'blocked') =>
    storage.system.permissions.setToolSetting(
      { userId: me.userId, clientId: me.clientId, connectionId, tool: 'test.mail' },
      state,
      now,
    );

  test('Ask me first on an account asks about a read that touches it, and not one naming another', async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    expect(await permissions.call(mine())).toMatchObject({ status: 'succeeded' });
    await setOn(second.id, 'ask');
    const before = searched;
    // You are asked first, and nothing is read until you answer (D267).
    const asked = await permissions.call(mine({ input: { query: 'hotel' } }));
    expect(asked).toMatchObject({ status: 'waiting', created: true });
    expect(searched).toBe(before);
    const named = await permissions.call(mine({ account: 'acct-1@provider.example' }));
    expect(named).toMatchObject({ status: 'succeeded' });
    const result = (named as { result: RunResult }).result;
    expect(result.accounts.map((a) => a.id)).toEqual([first.id]);
    // A record of a read that touched only an allowed account opens at once.
    expect((await permissions.details(me, result.execution!.id, 0)).outcome).toMatchObject({
      status: 'succeeded',
    });
    // Blocked since, it no longer opens, and says which account.
    await setOn(first.id, 'blocked');
    expect((await permissions.details(me, result.execution!.id, 0)).outcome).toMatchObject({
      status: 'assistant_blocked',
      own: { blocked: [{ id: first.id, label: 'acct-1@provider.example' }] },
    });
    // With every account Blocked, nothing is read.
    await setOn(second.id, 'blocked');
    expect(await permissions.call(mine({ input: { query: 'new' } }))).toMatchObject({
      status: 'assistant_blocked',
      own: { blocked: [{ id: first.id }, { id: second.id }] },
    });
  });
});

describe('owner preview', () => {
  test('reads a few of the owner’s own records with the request’s inputs, and logs nothing', async () => {
    const account = await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    const preview = await permissions.preview(asked.request, account.id);
    expect(preview).toMatchObject({
      outcome: 'results',
      // More pages to read: how many there are is not known.
      count: null,
      note: 'Your own results for this request, shown only to you.',
    });
    expect(preview.sample.map((r) => r.id)).toEqual(['a1', 'a2', 'a3']);
    expect(
      await storage.system.accessLog.page({ ownerId: idOf('user', 'owner'), limit: 10 }),
    ).toEqual([]);
  });

  test('looks on a little when a page is empty, then says nothing matches', async () => {
    const account = await connect('owner', 'acct-1');
    const asked = (await permissions.call(call({ input: { query: 'nothing' } }))) as {
      request: Permission;
    };
    expect(await permissions.preview(asked.request, account.id)).toEqual({
      outcome: 'none',
      count: 0,
      sample: [],
      note: 'Nothing matches this request right now.',
    });
  });

  test('a provider failure is a note, not an error', async () => {
    const account = await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    mailboxes = null as unknown as typeof mailboxes;
    expect(await permissions.preview(asked.request, account.id)).toMatchObject({
      outcome: 'unavailable',
      note: 'Your results could not be loaded right now.',
    });
  });
});

describe('two connectors serving one capability', () => {
  beforeEach(async () => {
    await build(new ConnectorRegistry().add(fake, { id: 'x' }).add(other, { id: 'y' }));
    mailboxes['other-1'] = [
      { id: 'o1', at: '2026-10-16T09:00:00Z', subject: 'trip seats', body: 'Body o1' },
      { id: 'o2', at: '2026-10-11T09:00:00Z', subject: 'trip visa', body: 'Body o2' },
      { id: 'o3', at: '2026-10-10T09:00:00Z', subject: 'trip insurance', body: 'Body o3' },
    ];
  });

  test('a kept read is followed and its records opened by each account’s own connector', async () => {
    await connect('owner', 'acct-1');
    await connect('owner', 'other-1', 'other');
    const { requestId, result } = await readOnce();
    expect(subjects(result)).toContain('trip insurance');
    // Followed: each account's records read again by its own connector.
    const followed = await permissions.call(call({ requestId }));
    expect(followed).toMatchObject({ status: 'succeeded' });
    sameRead((followed as { result: RunResult }).result, result);
    // Opened in full: a deferred record of each account.
    const index = (subject: string) => subjects(result).indexOf(subject);
    for (const [subject, body] of [
      ['trip hotel', 'Body a3'],
      ['trip insurance', 'Body o3'],
    ] as const) {
      const { outcome } = await permissions.details(asker, result.execution!.id, index(subject));
      expect((outcome as { result: RunResult }).result.output).toMatchObject({
        messages: [{ subject, body_text: body }],
      });
    }
  });
});

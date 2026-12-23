/**
 * Settings × paths, as a table: each row is a setting on a permission, the
 * path an assistant takes, and the expected answer (the assistant authorized
 * again, and the holder's or owner's check, on every path). A row Embassy does
 * not match yet names the gap and what Embassy answers instead, so a new
 * setting or path cannot land without a stated answer for each.
 *
 * Seeded from the behaviour review of 2026-10-20 (G7, G9, G10, G12). The account
 * is a kept one (Gmail's shape: records open in full and carry attachments).
 * The caller is someone else's assistant, except under Ask each time and
 * Blocked, which a person sets only for their own agents on their own data
 * (D263): there it is the owner's own.
 */
import { ConnectorRegistry, defineCapability, defineConnector } from '@embassys/connector-sdk';
import { idOf } from '@embassys/storage';
import type { Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  Access,
  AccessError,
  Connections,
  Permissions,
  Vault,
  type CallOutcome,
  type CallRequest,
  type People,
} from '../src/index.ts';

interface Message {
  id: string;
  subject: string;
  body: string;
}
const MAIL: Message[] = [
  { id: 'm1', subject: 'trip plan', body: 'Body m1' },
  { id: 'm2', subject: 'trip tickets', body: 'Body m2' },
  { id: 'm3', subject: 'trip hotel', body: 'Body m3' },
];
/** The first two records come in full; the third opens with `details`. */
const FULL = 2;

const record = z.object({ id: z.string(), subject: z.string(), body: z.string().optional() });
const output = z.object({ messages: z.array(record) });
const listed = (m: Message, full: boolean) => ({
  id: m.id,
  subject: m.subject,
  ...(full ? { body: m.body } : {}),
});

const mail = defineCapability({
  id: 'test.mail',
  toolName: 'test_mail',
  kind: 'email',
  effect: 'read',
  title: 'Mail',
  description: 'Searches mail',
  input: z.object({ query: z.string() }),
  output,
  list: { records: 'messages' },
  approval: { rule: { match: 'exact' }, asks: 'wants to search your email', purpose: 'Mail' },
  run: async (_context, input: { query: string }) => ({
    messages: MAIL.filter((m) => m.subject.includes(input.query)).map((m, i) =>
      listed(m, i < FULL),
    ),
  }),
  keep: {
    recall: async (_context, _input, kept) => ({
      messages: kept.ids.flatMap((id) => {
        const m = MAIL.find((x) => x.id === id);
        return m ? [listed(m, kept.full.includes(id))] : [];
      }),
    }),
    full: (r) => typeof r.body === 'string',
    details: {
      fields: ['body'],
      open: async (_context, _input, id) =>
        listed(
          MAIL.find((x) => x.id === id)!,
          true,
        ),
    },
    files: {
      read: async (_context, _input, id) => {
        const content = new TextEncoder().encode(`file of ${id}`);
        return {
          record: listed(
            MAIL.find((x) => x.id === id)!,
            true,
          ),
          file: {
            filename: `${id}.txt`,
            mimeType: 'text/plain',
            size: content.length,
            content: async () => new Uint8Array(content),
          },
        };
      },
    },
  },
});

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
      expiresAt: new Date('2026-10-21T12:00:00Z'),
      scopes: [],
    }),
    refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
    identify: async () => ({ subject: 'acct-1', label: 'owner@provider.example' }),
  },
  capabilities: [mail],
});

const PEOPLE = [
  { id: idOf('user', 'owner'), email: 'owner@example.com', username: 'olive', name: 'Olive' },
  { id: idOf('user', 'asker'), email: 'asker@example.com', username: 'riley', name: 'Riley' },
];
const people: People = {
  find: async (t) => PEOPLE.find((p) => p.username === t) ?? null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};

/** A holder's setting, applied to the permission (or the assistant) before the path runs. */
type Setting = 'allowed' | 'ask' | 'blocked' | 'disconnected' | 'owner checks';
/** What the assistant does: a new call, or a follow-up of a read it already got. */
type Path =
  | 'call'
  | 'follow'
  | 'details'
  | 'attachment'
  | 'attachment confirmed'
  | 'attachment refused'
  | 'download'
  | 'holder approves'
  | 'account removed';

interface Row {
  setting: Setting;
  path: Path;
  /**
   * The expected answer: a status, a refusal reason, `pending_review:<who
   * checks>`, `waiting` (asked of the holder before anything is read, D267), or `file`.
   */
  expected: string;
  /** Where Embassy differs still: the gap and what Embassy answers now. */
  gap?: { id: string; embassy: string };
}

const ROWS: Row[] = [
  // A new call: it picks the permission, then the holder's or owner's check.
  { setting: 'allowed', path: 'call', expected: 'succeeded' },
  // Ask each time asks the holder before anything is read (D267).
  { setting: 'ask', path: 'call', expected: 'waiting' },
  { setting: 'blocked', path: 'call', expected: 'assistant_blocked' },
  { setting: 'disconnected', path: 'call', expected: 'credential_inactive' },
  { setting: 'owner checks', path: 'call', expected: 'pending_review:owner' },
  // Following a read it got: `result` authorizes again, no new check.
  { setting: 'allowed', path: 'follow', expected: 'succeeded' },
  { setting: 'ask', path: 'follow', expected: 'succeeded' },
  { setting: 'blocked', path: 'follow', expected: 'assistant_blocked' },
  { setting: 'disconnected', path: 'follow', expected: 'credential_inactive' },
  { setting: 'owner checks', path: 'follow', expected: 'succeeded' },
  // Opening a record of it: `get_record_details`, a new execution, checked again.
  { setting: 'allowed', path: 'details', expected: 'succeeded' },
  { setting: 'ask', path: 'details', expected: 'pending_review:holder' },
  { setting: 'blocked', path: 'details', expected: 'assistant_blocked' },
  { setting: 'disconnected', path: 'details', expected: 'credential_inactive' },
  { setting: 'owner checks', path: 'details', expected: 'pending_review:owner' },
  // An attachment's link: `get_attachment_download`, a new execution, checked again.
  { setting: 'allowed', path: 'attachment', expected: 'succeeded' },
  { setting: 'ask', path: 'attachment', expected: 'pending_review:holder' },
  { setting: 'blocked', path: 'attachment', expected: 'assistant_blocked' },
  { setting: 'disconnected', path: 'attachment', expected: 'credential_inactive' },
  { setting: 'owner checks', path: 'attachment', expected: 'pending_review:owner' },
  // Asking again once the first checker said yes: the link, or on to the owner when they check too.
  { setting: 'ask', path: 'attachment confirmed', expected: 'succeeded' },
  { setting: 'owner checks', path: 'attachment confirmed', expected: 'succeeded' },
  { setting: 'ask', path: 'attachment refused', expected: 'rejected' },
  { setting: 'owner checks', path: 'attachment refused', expected: 'rejected' },
  // The file, from a link made before the change: `download` authorizes again.
  { setting: 'allowed', path: 'download', expected: 'file' },
  { setting: 'ask', path: 'download', expected: 'file' },
  { setting: 'blocked', path: 'download', expected: 'own_agent_blocked' },
  { setting: 'disconnected', path: 'download', expected: 'credential_inactive' },
  { setting: 'owner checks', path: 'download', expected: 'file' },
  // The holder approves a read asked of them first (D267), after the change: the call it
  // lets run is authorized again.
  { setting: 'ask', path: 'holder approves', expected: 'succeeded' },
  { setting: 'blocked', path: 'holder approves', expected: 'assistant_blocked' },
  { setting: 'disconnected', path: 'holder approves', expected: 'credential_inactive' },
  // A held read whose account the owner took off the permission
  // expired, so checking it answers as one already decided (`review`).
  { setting: 'owner checks', path: 'account removed', expected: 'review_already_decided' },
];

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let connections: Connections;
let permissions: Permissions;
let now: Date;
let disconnected: boolean;

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  for (const p of PEOPLE) await harness.addUser(p.id, p.email);
  now = new Date('2026-10-20T12:00:00Z');
  disconnected = false;
  const registry = new ConnectorRegistry().add(fake, { id: 'x' });
  const vault = await Vault.fromKey(Vault.generateKey());
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  const access = new Access({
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
    assistantActive: async (userId, clientId) =>
      !(disconnected && clientId === 'claude' && userId !== undefined),
  });
});

const asker = { userId: idOf('user', 'asker'), clientId: 'claude' };
/** The owner's own agent. */
const mine = { userId: idOf('user', 'owner'), clientId: 'claude' };
let caller = asker;
const call = (overrides: Partial<CallRequest> = {}): CallRequest => ({
  caller,
  target: 'olive',
  capability: 'test.mail',
  input: { query: 'trip' },
  ...overrides,
});

/** Whether a setting is one a person sets for their own agents on their own data (D263). */
const ownSetting = (setting: Setting) => setting === 'ask' || setting === 'blocked';

/**
 * A live permission for the read, attachments included: the owner's
 * approval of the asker's request, or their own, approved at once (D42) on
 * an account whose reads the owner allowed for all their agents (D289).
 */
async function granted(): Promise<string> {
  const url = new URL(await connections.start(idOf('user', 'owner'), 'fake'));
  await connections.complete(idOf('user', 'owner'), 'fake', url.searchParams.get('state')!, 'good');
  await permissions.keepReads([idOf('user', 'owner')]);
  if (caller === mine) {
    const ran = (await permissions.call(call())) as { permission: { id: string } };
    return ran.permission.id;
  }
  const asked = (await permissions.call(call())) as { request: { id: string } };
  await permissions.approve(idOf('user', 'owner'), idOf('permission', asked.request.id), {
    attachmentDownloads: true,
  });
  return asked.request.id;
}

async function apply(setting: Setting, permissionId: string): Promise<void> {
  if (ownSetting(setting)) {
    const permission = (await storage.system.permissions.get(idOf('permission', permissionId)))!;
    await storage.system.permissions.setToolSetting(
      {
        userId: idOf('user', 'owner'),
        clientId: 'claude',
        connectionId: permission.connectionIds[0]!,
        tool: 'test.mail',
      },
      setting === 'ask' ? 'ask' : 'blocked',
      now,
    );
  }
  if (setting === 'owner checks')
    await storage.system.permissions.checkEach(
      idOf('permission', permissionId),
      idOf('user', 'owner'),
      now,
    );
  if (setting === 'disconnected') disconnected = true;
}

/** An outcome as the table states it. */
function stated(outcome: CallOutcome | { status: string }): string {
  return outcome.status === 'pending_review' && 'checkedBy' in outcome
    ? `pending_review:${outcome.checkedBy}`
    : outcome.status;
}

async function answer(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AccessError) return error.reason;
    throw error;
  }
}

/** Runs one row from a live permission, and says what came back. */
async function walk(row: Row): Promise<string> {
  caller = ownSetting(row.setting) || row.path === 'holder approves' ? mine : asker;
  const permissionId = await granted();
  if (row.path === 'call') {
    await apply(row.setting, permissionId);
    return answer(async () => stated(await permissions.call(call())));
  }
  if (row.path === 'holder approves') {
    await apply('ask', permissionId);
    const asked = await permissions.call(call());
    expect(asked.status).toBe('waiting');
    const id = (asked as { request: { id: string } }).request.id;
    await permissions.approve(caller.userId, idOf('permission', id), {});
    if (row.setting !== 'ask') await apply(row.setting, permissionId);
    return answer(async () => stated(await permissions.call(call({ requestId: id }))));
  }
  if (row.path === 'account removed') {
    await apply(row.setting, permissionId);
    const held = await permissions.call(call());
    const id = idOf('execution', (held as { execution: { id: string } }).execution.id);
    const permission = (await storage.system.permissions.get(idOf('permission', permissionId)))!;
    await permissions.dropped(permission, permission.connectionIds);
    return answer(async () => {
      await permissions.decideRead(idOf('user', 'owner'), id, true);
      return 'succeeded';
    });
  }
  // Every other path follows a read the assistant already got.
  const read = await permissions.call(call());
  expect(read.status).toBe('succeeded');
  const executionId = (read as { result: { execution: { id: string } } }).result.execution.id;
  const link =
    row.path === 'download'
      ? (
          (await permissions.attachment(caller, idOf('execution', executionId), 0, 0)) as {
            token: string;
          }
        ).token
      : null;
  await apply(row.setting, permissionId);
  return answer(async () => {
    switch (row.path) {
      case 'follow':
        return stated(await permissions.call(call({ requestId: permissionId })));
      case 'details':
        return stated(
          (await permissions.details(caller, idOf('execution', executionId), FULL)).outcome,
        );
      case 'attachment':
        return stated(await permissions.attachment(caller, idOf('execution', executionId), 0, 0));
      case 'attachment confirmed':
      case 'attachment refused': {
        const held = (await permissions.attachment(
          caller,
          idOf('execution', executionId),
          0,
          0,
        )) as {
          execution: { id: string };
        };
        await permissions.decideRead(
          idOf('user', row.setting === 'ask' ? caller.userId : 'owner'),
          idOf('execution', held.execution.id),
          row.path === 'attachment confirmed',
        );
        return stated(await permissions.attachment(caller, idOf('execution', executionId), 0, 0));
      }
      default:
        await permissions.download(idOf('execution', executionId), link!);
        return 'file';
    }
  });
}

describe('parity: settings × paths', () => {
  test.each(ROWS.map((row) => [`${row.setting} · ${row.path}`, row] as const))(
    '%s',
    async (_name, row) => {
      expect(await walk(row)).toBe(row.gap?.embassy ?? row.expected);
    },
  );

  test('every setting has an answer on every path it can take', () => {
    const paths: Path[] = ['call', 'follow', 'details', 'attachment', 'download'];
    const settings: Setting[] = ['allowed', 'ask', 'blocked', 'disconnected', 'owner checks'];
    for (const path of paths)
      for (const setting of settings)
        expect(
          ROWS.some((r) => r.path === path && r.setting === setting),
          `${setting} · ${path}`,
        ).toBe(true);
  });
});

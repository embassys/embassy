import { expect } from 'vite-plus/test';
import { idOf } from '../src/index.ts';
import type { Id, Kept, Storage } from '../src/index.ts';
import { NOW, OWNER, OTHER } from './harness.ts';

/**
 * Rows of the `executions` and `actions` tables as migration 0012 finds them,
 * for each backend's migration test to write in its own dialect before 0012
 * runs; `expectMovedRows` then checks what each reads as in the one table.
 */
export const MOVED = {
  at: NOW,
  expiresAt: new Date(NOW.getTime() + 10 * 60_000),
  kept: {
    input: { query: 'from:bob' },
    parts: [
      {
        connectionId: idOf('connection', 'c-1'),
        ids: ['m-1', 'm-2'],
        full: ['m-1'],
        details: ['metadata-m-1', null],
        cursor: null,
        digest: 'digest-1',
      },
    ],
    skipped: [],
    order: [
      [0, 0],
      [0, 1],
    ],
  } satisfies Kept,
  /** Reads: `review` as the old table had it; `parent` opens `child`. */
  reads: [
    { id: '10000000-0000-4000-8000-000000000001', review: null, kept: true, parent: null },
    {
      id: '10000000-0000-4000-8000-000000000002',
      review: null,
      kept: true,
      parent: '10000000-0000-4000-8000-000000000001',
    },
    { id: '10000000-0000-4000-8000-000000000003', review: 'pending', kept: true, parent: null },
    { id: '10000000-0000-4000-8000-000000000004', review: 'approved', kept: true, parent: null },
    { id: '10000000-0000-4000-8000-000000000005', review: null, kept: false, parent: null },
  ],
  /** Writes, as the old table had them. */
  writes: [
    {
      id: '20000000-0000-4000-8000-000000000001',
      key: 'w-1',
      status: 'pending_review',
      sealed: 'sealed-1',
      holderCheck: false,
      receipt: null,
      decided: false,
    },
    {
      id: '20000000-0000-4000-8000-000000000002',
      key: 'w-2',
      status: 'pending_review',
      sealed: 'sealed-2',
      holderCheck: true,
      receipt: null,
      decided: false,
    },
    {
      id: '20000000-0000-4000-8000-000000000003',
      key: 'w-3',
      status: 'succeeded',
      sealed: null,
      holderCheck: false,
      receipt: { sealed: 'receipt-3' },
      decided: true,
    },
    {
      id: '20000000-0000-4000-8000-000000000004',
      key: 'w-4',
      status: 'rejected',
      sealed: null,
      holderCheck: true,
      receipt: null,
      decided: true,
    },
  ],
} as const;

/**
 * After migration 0012, the rows of `MOVED` (owned by `owner`, held by
 * `other`, under `permissionId`) read as they did, and behave as rows written
 * since.
 */
export async function expectMovedRows(
  storage: Storage,
  permissionId: Id<'permission'>,
): Promise<void> {
  const [parent, child, held, approved, expired] = MOVED.reads.map((r) => idOf('execution', r.id));
  const common = {
    ownerId: OWNER,
    holderId: OTHER,
    clientId: 'client-1',
    permissionId,
    capability: 'mail.read',
    fingerprint: 'f-1',
    createdAt: MOVED.at,
    expiresAt: MOVED.expiresAt,
  };
  expect(await storage.system.executions.get(parent!)).toEqual({
    ...common,
    id: parent,
    parentId: null,
    recordIndex: null,
    kept: MOVED.kept,
    review: null,
    reviewerId: OWNER,
    thenOwner: false,
    attachment: null,
  });
  expect(await storage.system.executions.opened(parent!, 0)).toMatchObject({
    id: child,
    review: null,
  });
  expect(await storage.system.executions.get(held!)).toMatchObject({ review: 'pending' });
  expect(await storage.system.executions.get(approved!)).toMatchObject({ review: 'approved' });
  expect(await storage.system.executions.get(expired!)).toMatchObject({ kept: null, review: null });
  expect((await storage.system.executions.held(OTHER, MOVED.at)).map((e) => e.id)).toEqual([held]);

  const [owned, checked, sent, refused] = MOVED.writes.map((w) => idOf('action', w.id));
  const write = {
    permissionId,
    ownerId: OWNER,
    holderId: OTHER,
    capability: 'mail.send',
    requestedBy: 'client-1',
    error: null,
    createdAt: MOVED.at,
    reviewExpiresAt: MOVED.expiresAt,
  };
  expect(await storage.system.actions.get(owned!)).toEqual({
    ...write,
    id: owned,
    key: 'w-1',
    status: 'pending_review',
    receipt: null,
    holderCheck: false,
    decidedAt: null,
    dispatchedAt: null,
  });
  expect(await storage.system.actions.input(owned!)).toBe('sealed-1');
  expect(await storage.system.actions.get(checked!)).toMatchObject({ holderCheck: true });
  expect(await storage.system.actions.input(checked!)).toBe('sealed-2');
  expect(await storage.system.actions.input(sent!)).toBeNull();
  expect(await storage.system.actions.get(sent!)).toMatchObject({
    status: 'succeeded',
    receipt: { sealed: 'receipt-3' },
    decidedAt: MOVED.at,
  });
  expect(await storage.system.actions.get(refused!)).toMatchObject({
    status: 'rejected',
    holderCheck: true,
  });
  // Each view sees only its own rows, whatever kind of ID it is given.
  expect(await storage.system.actions.get(idOf('action', parent!))).toBeNull();
  expect(await storage.system.executions.get(idOf('execution', owned!))).toBeNull();
  // The same write is still the same one, and each waits for whoever checks it.
  const again = await storage.system.actions.hold(
    {
      permissionId,
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'mail.send',
      key: 'w-3',
      sealed: 'sealed-again',
      requestedBy: 'client-1',
      reviewExpiresAt: MOVED.expiresAt,
    },
    MOVED.at,
  );
  expect(again).toMatchObject({ created: false, action: { id: sent } });
  expect(await storage.system.actions.pass(checked!, OTHER, MOVED.at)).toMatchObject({
    holderCheck: false,
  });
  expect(await storage.system.actions.start(owned!, OWNER, MOVED.at)).toMatchObject({
    status: 'running',
  });
}

import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf, RUNNING_LAPSE_MS, UNKNOWN_KEEP_MS, type Id } from '../src/index.ts';
import type { Kept, NewExecution, NewAction, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OWNER, OTHER, nothing } from './harness.ts';

/** Writes held for confirmation. */
export function actions(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('actions', () => {
    const HOUR = 3_600_000;
    async function permissionId() {
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.send',
          terms: { scope: { to: ['bob@example.com'] } },
          termsKey: 'k',
          purpose: 'Send email',
          requestedBy: 'client-1',
          requestExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
          askedUntil: null,
        },
        NOW,
      );
      return permission.id;
    }
    const write = (
      permission: Id<'permission'>,
      overrides: Partial<NewAction> = {},
    ): NewAction => ({
      permissionId: permission,
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'mail.send',
      key: 'write-1',
      sealed: 'sealed-input',
      requestedBy: 'client-1',
      reviewExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
      ...overrides,
    });

    test('an ID that names nothing finds nothing', async () => {
      const id = nothing('permission');
      const action = nothing('action');
      expect(await storage.system.permissions.get(id)).toBeNull();
      expect(await storage.system.permissions.deny(id, OWNER, NOW)).toBeNull();
      expect(await storage.system.permissions.revoke(id, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.get(action)).toBeNull();
      expect(await storage.system.actions.latest(id, 'write-1')).toBeNull();
      expect(await storage.system.actions.list({ permissionId: id })).toEqual([]);
      expect(await storage.system.actions.start(action, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.reject(action, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.pass(action, OTHER, NOW)).toBeNull();
      await storage.system.actions.settle(id, 'expired', NOW);
    });

    test('holds a write, and the same write again is the same one', async () => {
      const id = await permissionId();
      const first = await storage.system.actions.hold(write(id), NOW);
      expect(first.created).toBe(true);
      const { sealed, ...asked } = write(id);
      expect(first.action).toMatchObject({
        ...asked,
        status: 'pending_review',
        receipt: null,
        error: null,
        decidedAt: null,
      });
      // The input is read on its own, never with the row (D117).
      expect(first.action).not.toHaveProperty('sealed');
      expect(await storage.system.actions.input(first.action.id)).toBe(sealed);
      expect(await storage.system.actions.input(nothing('action'))).toBeNull();
      expect(await storage.system.actions.hold(write(id, { sealed: OTHER }), NOW)).toEqual({
        action: first.action,
        created: false,
      });
      const second = await storage.system.actions.hold(write(id, { key: 'write-2' }), NOW);
      expect(second.created).toBe(true);
      expect(await storage.system.actions.get(first.action.id)).toEqual(first.action);
      expect(await storage.system.actions.latest(id, 'write-2')).toEqual(second.action);
      expect(
        (await storage.system.actions.list({ permissionId: id })).map((a) => a.key).sort(),
      ).toEqual(['write-1', 'write-2']);
      expect(
        await storage.system.actions.list({ ownerId: OWNER, status: 'pending_review' }),
      ).toHaveLength(2);
    });

    test('the owner confirms once; the write ends with its receipt and the input goes', async () => {
      const id = await permissionId();
      const { action } = await storage.system.actions.hold(write(id), NOW);
      expect(await storage.system.actions.start(action.id, OTHER, NOW)).toBeNull();
      const [a, b] = await Promise.all([
        storage.system.actions.start(action.id, OWNER, NOW),
        storage.system.actions.start(action.id, OWNER, NOW),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((a ?? b)!).toMatchObject({ status: 'running', decidedAt: NOW });
      const done = await storage.system.actions.finish(action.id, {
        status: 'succeeded',
        receipt: { id: 'm-1' },
      });
      expect(done).toMatchObject({ status: 'succeeded', receipt: { id: 'm-1' } });
      expect(await storage.system.actions.input(action.id)).toBeNull();
      expect(
        await storage.system.actions.finish(action.id, { status: 'failed', error: 'x' }),
      ).toBeNull();
      // Done is done: the same write again is that one.
      expect((await storage.system.actions.hold(write(id), NOW)).action.id).toBe(action.id);
    });

    test('a write keeps what Auto decided for it, while held and after (D264)', async () => {
      const id = await permissionId();
      const auto = { tool: 'mail.send', note: 'The recipient is new', approved: false };
      const { action } = await storage.system.actions.hold(
        write(id, { holderCheck: true, auto }),
        NOW,
      );
      expect(action.auto).toEqual(auto);
      expect(await storage.system.actions.get(action.id)).toMatchObject({ auto });
      expect(await storage.system.actions.pass(action.id, OTHER, NOW)).toMatchObject({ auto });
      const plain = await storage.system.actions.hold(write(id, { key: 'write-2' }), NOW);
      expect(plain.action.auto).toBeUndefined();
    });

    test('a write keeps why the assistant made it, after its input goes', async () => {
      const id = await permissionId();
      const purpose = 'Reply to the venue about Friday';
      const { action } = await storage.system.actions.hold(write(id, { purpose }), NOW);
      expect(action.purpose).toBe(purpose);
      expect(await storage.system.actions.get(action.id)).toMatchObject({ purpose });
      expect(await storage.system.actions.reject(action.id, OWNER, NOW)).toMatchObject({ purpose });
      expect(await storage.system.actions.input(action.id)).toBeNull();
      const plain = await storage.system.actions.hold(write(id, { key: 'write-2' }), NOW);
      expect(plain.action.purpose).toBeUndefined();
    });

    test('only the requesting assistant claims an approved protected write, once', async () => {
      const id = await permissionId();
      const { actions } = storage.system;
      const { action } = await actions.hold(write(id), NOW);
      const claim = () => actions.claim(action.id, OTHER, 'client-1', NOW);
      expect(await claim()).toBeNull();
      expect(await actions.start(action.id, OWNER, NOW, 'chosen', 'defer')).toMatchObject({
        status: 'running',
        dispatchedAt: null,
        decidedAt: NOW,
      });
      expect(await actions.start(action.id, OWNER, NOW)).toBeNull();
      expect(await actions.reject(action.id, OWNER, NOW)).toBeNull();
      expect(await actions.claim(action.id, OWNER, 'client-1', NOW)).toBeNull();
      expect(await actions.claim(action.id, OTHER, 'client-2', NOW)).toBeNull();
      expect(await actions.finish(action.id, { status: 'failed', error: 'invalid' })).toBeNull();
      expect(await actions.input(action.id)).toBe('chosen');
      expect((await Promise.all([claim(), claim()])).filter(Boolean)).toHaveLength(1);
      expect((await actions.get(action.id))?.dispatchedAt).toEqual(NOW);
      await actions.settle(id, 'expired', NOW);
      expect((await actions.finish(action.id, { status: 'succeeded', receipt: {} }))?.status).toBe(
        'succeeded',
      );
      expect(await claim()).toBeNull();
    });

    test('a protected approval expires or is cancelled before dispatch', async () => {
      const id = await permissionId();
      const { actions, cleanup } = storage.system;
      const later = new Date(NOW.getTime() + HOUR);
      for (const key of ['cancel', 'timeout']) {
        const { action } = await actions.hold(write(id, { key, reviewExpiresAt: later }), NOW);
        await actions.start(action.id, OWNER, NOW, undefined, 'defer');
        if (key === 'cancel') await actions.settle(id, 'expired', NOW);
        else {
          expect(await actions.claim(action.id, OTHER, 'client-1', later)).toBeNull();
          expect(await actions.lapse(later, 10)).toEqual([]);
          await cleanup.sweep(later, 10);
        }
        expect((await actions.get(action.id))?.status).toBe('expired');
        expect(await actions.input(action.id)).toBeNull();
        expect(await actions.claim(action.id, OTHER, 'client-1', NOW)).toBeNull();
      }
    });

    test('a write the holder checks first waits for them, then for the owner', async () => {
      const id = await permissionId();
      const { action } = await storage.system.actions.hold(write(id, { holderCheck: true }), NOW);
      expect(action.holderCheck).toBe(true);
      expect(
        await storage.system.actions.list({ holderId: OTHER, status: 'pending_review' }),
      ).toEqual([action]);
      // The owner can neither run nor refuse it yet; the holder cannot run it.
      expect(await storage.system.actions.start(action.id, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.reject(action.id, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.pass(action.id, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.pass(action.id, OTHER, NOW)).toMatchObject({
        holderCheck: false,
        status: 'pending_review',
      });
      expect(await storage.system.actions.pass(action.id, OTHER, NOW)).toBeNull();
      // Now it is the owner's: the holder can no longer refuse it.
      expect(await storage.system.actions.reject(action.id, OTHER, NOW)).toBeNull();
      expect(await storage.system.actions.start(action.id, OWNER, NOW, 'v1:chosen')).toMatchObject({
        status: 'running',
      });
      expect(await storage.system.actions.input(action.id)).toBe('v1:chosen');

      const refused = await storage.system.actions.hold(
        write(id, { key: 'write-2', holderCheck: true }),
        NOW,
      );
      expect(await storage.system.actions.reject(refused.action.id, OTHER, NOW)).toMatchObject({
        status: 'rejected',
      });
      expect(await storage.system.actions.input(refused.action.id)).toBeNull();
      const lapsed = await storage.system.actions.hold(
        write(id, { key: 'write-3', holderCheck: true }),
        NOW,
      );
      expect(
        await storage.system.actions.pass(
          lapsed.action.id,
          OTHER,
          new Date(NOW.getTime() + 25 * HOUR),
        ),
      ).toBeNull();
    });

    test('a refused or lapsed write can be asked again', async () => {
      const id = await permissionId();
      const { action } = await storage.system.actions.hold(write(id), NOW);
      expect(await storage.system.actions.reject(action.id, OTHER, NOW)).toBeNull();
      expect(await storage.system.actions.reject(action.id, OWNER, NOW)).toMatchObject({
        status: 'rejected',
      });
      expect(await storage.system.actions.input(action.id)).toBeNull();
      const again = await storage.system.actions.hold(write(id), NOW);
      expect(again.created).toBe(true);
      const later = new Date(NOW.getTime() + 25 * HOUR);
      expect(await storage.system.actions.start(again.action.id, OWNER, later)).toBeNull();
      const third = await storage.system.actions.hold(write(id), later);
      expect(third.created).toBe(true);
      expect(await storage.system.actions.get(again.action.id)).toMatchObject({
        status: 'expired',
      });
      expect(await storage.system.actions.input(again.action.id)).toBeNull();
      expect(await storage.system.actions.latest(id, 'write-1')).toMatchObject({
        id: third.action.id,
      });
    });

    test('a write on your own data that you check first runs once you pass it', async () => {
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OWNER,
          capability: 'mail.send',
          terms: { scope: { to: ['bob@example.com'] } },
          termsKey: 'own',
          purpose: 'Send email',
          requestedBy: 'client-1',
          requestExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
          askedUntil: null,
        },
        NOW,
      );
      const own = { holderId: OWNER, holderCheck: true };
      const { action } = await storage.system.actions.hold(write(permission.id, own), NOW);
      expect(await storage.system.actions.start(action.id, OWNER, NOW)).toBeNull();
      expect(await storage.system.actions.pass(action.id, OWNER, NOW)).toMatchObject({
        holderCheck: false,
      });
      expect(await storage.system.actions.start(action.id, OWNER, NOW)).toMatchObject({
        status: 'running',
      });
      expect(await storage.system.actions.input(action.id)).toBe('sealed-input');
      // Refused while they check it, it stays theirs to have refused.
      const refused = await storage.system.actions.hold(
        write(permission.id, { ...own, key: 'write-2' }),
        NOW,
      );
      expect(await storage.system.actions.reject(refused.action.id, OWNER, NOW)).toMatchObject({
        status: 'rejected',
        holderCheck: true,
      });
      expect(await storage.system.actions.input(refused.action.id)).toBeNull();
    });

    test('a write whose outcome is not known keeps its input, is the same write, and resolves once (D244)', async () => {
      const id = await permissionId();
      const sent = new Date(NOW.getTime() - 2 * 24 * HOUR);
      const { action } = await storage.system.actions.hold(write(id, { key: 'unclear' }), sent);
      expect(await storage.system.actions.start(action.id, OWNER, sent)).toMatchObject({
        status: 'running',
        dispatchedAt: sent,
      });
      const unknown = await storage.system.actions.finish(action.id, {
        status: 'unknown',
        error: 'temporarily_unavailable',
      });
      expect(unknown).toMatchObject({ status: 'unknown', error: 'temporarily_unavailable' });
      // Kept, so the job can ask the provider; asking again is this write, never a new one.
      expect(await storage.system.actions.input(action.id)).toBe('sealed-input');
      expect(await storage.system.actions.hold(write(id, { key: 'unclear' }), NOW)).toEqual({
        action: unknown,
        created: false,
      });
      expect((await storage.system.actions.unresolved(100)).map((a) => a.id)).toContain(action.id);
      expect(
        await storage.system.actions.resolve(action.id, {
          status: 'succeeded',
          receipt: { id: 'e-1' },
        }),
      ).toMatchObject({ status: 'succeeded', receipt: { id: 'e-1' } });
      expect(await storage.system.actions.input(action.id)).toBeNull();
      expect(
        await storage.system.actions.resolve(action.id, { status: 'failed', error: 'x' }),
      ).toBeNull();
      expect((await storage.system.actions.unresolved(100)).map((a) => a.id)).not.toContain(
        action.id,
      );
    });

    test('a write left running past its lapse becomes unknown, the oldest first (D244)', async () => {
      const id = await permissionId();
      const at = (minutes: number) => new Date(NOW.getTime() - 3 * 24 * HOUR + minutes * 60_000);
      const started: Id<'action'>[] = [];
      for (const [key, minutes] of [
        ['lost-2', 5],
        ['lost-1', 0],
        ['recent', 60],
      ] as const) {
        const { action } = await storage.system.actions.hold(write(id, { key }), at(minutes));
        await storage.system.actions.start(action.id, OWNER, at(minutes));
        started.push(action.id);
      }
      // Due for the job when the oldest lapses.
      expect((await storage.system.cleanup.nextDue())!.getTime()).toBeLessThanOrEqual(
        at(0).getTime() + RUNNING_LAPSE_MS,
      );
      const lapsed = await storage.system.actions.lapse(at(10), 10);
      expect(lapsed.map((a) => a.key)).toEqual(['lost-1', 'lost-2']);
      expect(lapsed.every((a) => a.status === 'unknown' && a.error === 'interrupted')).toBe(true);
      expect(await storage.system.actions.input(lapsed[0]!.id)).toBe('sealed-input');
      expect(await storage.system.actions.get(started[2]!)).toMatchObject({ status: 'running' });
      expect(await storage.system.actions.lapse(at(10), 10)).toEqual([]);
      // A running write ends as unknown only from running.
      expect(
        await storage.system.actions.finish(lapsed[0]!.id, { status: 'failed', error: 'x' }),
      ).toBeNull();
      // After a week nobody asks its provider any more: the sweep drops its input.
      await storage.system.cleanup.sweep(new Date(at(5).getTime() + UNKNOWN_KEEP_MS + 1), 100);
      expect(await storage.system.actions.input(lapsed[0]!.id)).toBeNull();
      expect(await storage.system.actions.get(lapsed[0]!.id)).toMatchObject({ status: 'unknown' });
      expect((await storage.system.actions.unresolved(100)).map((a) => a.id)).not.toContain(
        lapsed[0]!.id,
      );
    });

    test('settles every held write of a permission, and goes with it', async () => {
      const id = await permissionId();
      const one = await storage.system.actions.hold(write(id), NOW);
      await storage.system.actions.hold(write(id, { key: 'write-2' }), NOW);
      await storage.system.actions.start(one.action.id, OWNER, NOW);
      await storage.system.actions.settle(id, 'rejected', NOW);
      const statuses = Object.fromEntries(
        (await storage.system.actions.list({ permissionId: id })).map((a) => [a.key, a.status]),
      );
      expect(statuses).toEqual({ 'write-1': 'running', 'write-2': 'rejected' });
      // Or only the ones named.
      const three = await storage.system.actions.hold(write(id, { key: 'write-3' }), NOW);
      const four = await storage.system.actions.hold(write(id, { key: 'write-4' }), NOW);
      await storage.system.actions.settle(id, 'expired', NOW, []);
      await storage.system.actions.settle(id, 'expired', NOW, [three.action.id, nothing('action')]);
      expect(await storage.system.actions.get(three.action.id)).toMatchObject({
        status: 'expired',
      });
      expect(await storage.system.actions.input(three.action.id)).toBeNull();
      expect(await storage.system.actions.get(four.action.id)).toMatchObject({
        status: 'pending_review',
      });
      await harness.deleteUser(OTHER);
      expect(await storage.system.actions.list({ permissionId: id })).toEqual([]);
    });
  });
}

/** Kept reads, and reads and writes in one table. */
export function executions(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('executions', () => {
    const MINUTE = 60_000;
    const kept = (ids: string[]): Kept => ({
      input: { query: 'from:bob' },
      parts: [
        {
          connectionId: idOf('connection', 'c-1'),
          ids,
          full: ids.slice(0, 1),
          details: ids.map((id) => `metadata-${id}`),
          cursor: 'next',
          digest: 'digest-1',
        },
      ],
      skipped: [{ connectionId: idOf('connection', 'c-2'), reason: 'reconnect_required' }],
      order: ids.map((_, i): [number, number] => [0, i]),
    });
    async function permissionId(termsKey = 'k') {
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.read',
          terms: { inputs: { query: 'from:bob' } },
          termsKey,
          purpose: 'Read email',
          requestedBy: 'client-1',
          requestExpiresAt: new Date(NOW.getTime() + 60 * MINUTE),
          askedUntil: null,
        },
        NOW,
      );
      return permission.id;
    }
    const read = (
      permission: Id<'permission'> | null,
      overrides: Partial<NewExecution> = {},
    ): NewExecution => ({
      ownerId: OWNER,
      holderId: OTHER,
      clientId: 'client-1',
      permissionId: permission,
      capability: 'mail.read',
      fingerprint: 'f-1',
      parentId: null,
      recordIndex: null,
      kept: kept(['m-1', 'm-2']),
      expiresAt: new Date(NOW.getTime() + 10 * MINUTE),
      ...overrides,
    });
    const follow = (permission: Id<'permission'>, overrides = {}) => ({
      permissionId: permission,
      holderId: OTHER,
      clientId: 'client-1',
      capability: 'mail.read',
      fingerprint: 'f-1',
      ...overrides,
    });

    test('an ID that names nothing finds nothing', async () => {
      expect(await storage.system.executions.get(nothing('execution'))).toBeNull();
      expect(await storage.system.executions.latest(follow(nothing('permission')))).toBeNull();
      expect(await storage.system.executions.opened(nothing('execution'), 0)).toBeNull();
    });

    test('keeps a read with its IDs, and a follow finds the newest one', async () => {
      const id = await permissionId();
      const first = await storage.system.executions.create(read(id), NOW);
      expect(first).toEqual({
        execution: {
          ...read(id),
          id: first.execution.id,
          review: null,
          reviewerId: OWNER,
          thenOwner: false,
          attachment: null,
          createdAt: NOW,
        },
        created: true,
      });
      expect(await storage.system.executions.get(first.execution.id)).toEqual(first.execution);
      const later = new Date(NOW.getTime() + MINUTE);
      const second = await storage.system.executions.create(
        read(id, { expiresAt: new Date(later.getTime() + 20 * MINUTE) }),
        later,
      );
      expect(await storage.system.executions.latest(follow(id))).toEqual(second.execution);
      // Another assistant, input or holder follows nothing of these.
      expect(
        await storage.system.executions.latest(follow(id, { clientId: 'client-2' })),
      ).toBeNull();
      expect(await storage.system.executions.latest(follow(id, { fingerprint: 'f-2' }))).toBeNull();
      expect(await storage.system.executions.latest(follow(id, { holderId: OWNER }))).toBeNull();
      // The earlier read is still there while it has not expired.
      expect(await storage.system.executions.get(first.execution.id)).toEqual(first.execution);
      // A new read of the same thing replaces those that expired.
      const third = await storage.system.executions.create(
        read(id),
        new Date(NOW.getTime() + 11 * MINUTE),
      );
      expect(await storage.system.executions.get(first.execution.id)).toBeNull();
      expect(await storage.system.executions.get(second.execution.id)).not.toBeNull();
      expect(await storage.system.executions.latest(follow(id))).toEqual(third.execution);
    });

    test('a record is opened once from a read', async () => {
      const id = await permissionId();
      const { execution: parent } = await storage.system.executions.create(read(id), NOW);
      const child = (index: number) =>
        read(id, {
          fingerprint: `detail-${index}`,
          parentId: parent.id,
          recordIndex: index,
          kept: kept([`m-${index + 1}`]),
        });
      const opened = await storage.system.executions.create(child(1), NOW);
      expect(opened.created).toBe(true);
      expect(await storage.system.executions.create(child(1), NOW)).toEqual({
        execution: opened.execution,
        created: false,
      });
      expect(await storage.system.executions.opened(parent.id, 1)).toEqual(opened.execution);
      expect(await storage.system.executions.opened(parent.id, 0)).toBeNull();
      // An opened record is not a read a follow finds.
      expect(await storage.system.executions.latest(follow(id))).toEqual(parent);
    });

    test('an attachment is held once per attachment of a record, beside the opened record', async () => {
      const id = await permissionId();
      const { execution: parent } = await storage.system.executions.create(read(id), NOW);
      const attachment = (index: number) =>
        read(id, {
          fingerprint: 'detail-0',
          parentId: parent.id,
          recordIndex: 0,
          kept: kept(['m-1']),
          review: 'pending',
          reviewerId: OWNER,
          attachment: { index, sha256: `sha-${index}` },
        });
      const opened = await storage.system.executions.create(
        read(id, {
          fingerprint: 'detail-0',
          parentId: parent.id,
          recordIndex: 0,
          kept: kept(['m-1']),
        }),
        NOW,
      );
      const held = await storage.system.executions.create(attachment(1), NOW);
      expect(held).toMatchObject({
        created: true,
        execution: {
          review: 'pending',
          reviewerId: OWNER,
          attachment: { index: 1, sha256: 'sha-1' },
          kept: kept(['m-1']),
        },
      });
      expect(await storage.system.executions.create(attachment(1), NOW)).toEqual({
        execution: held.execution,
        created: false,
      });
      expect(await storage.system.executions.heldAttachment(parent.id, 0, 1)).toEqual(
        held.execution,
      );
      expect(await storage.system.executions.heldAttachment(parent.id, 0, 2)).toBeNull();
      expect(await storage.system.executions.heldAttachment(parent.id, 1, 1)).toBeNull();
      expect(await storage.system.executions.opened(parent.id, 0)).toEqual(opened.execution);
      expect(opened.execution.attachment).toBeNull();
      expect((await storage.system.executions.held(OWNER, NOW)).map((e) => e.id)).toEqual([
        held.execution.id,
      ]);
      const decided = await storage.system.executions.decide(held.execution.id, OWNER, true, NOW);
      expect(decided).toMatchObject({ review: 'approved', attachment: { index: 1 } });
      expect(await storage.system.executions.latest(follow(id))).toEqual(parent);
    });

    test('a read keeps what Auto decided for it, approved or held (D264)', async () => {
      const id = await permissionId();
      const approved = { tool: 'mail.read', note: 'Busy times only', approved: true };
      const ran = await storage.system.executions.create(read(id, { auto: approved }), NOW);
      expect(ran.execution.auto).toEqual(approved);
      expect(await storage.system.executions.get(ran.execution.id)).toMatchObject({
        auto: approved,
      });
      const asked = { tool: 'mail.read', note: 'It looked high-risk', approved: false };
      const held = await storage.system.executions.create(
        read(id, { fingerprint: 'f-2', review: 'pending', auto: asked }),
        NOW,
      );
      expect(held.execution).toMatchObject({ review: 'pending', auto: asked });
      const later = new Date(NOW.getTime() + MINUTE);
      expect(
        await storage.system.executions.decide(held.execution.id, OTHER, true, later),
      ).toMatchObject({ review: 'approved', auto: asked });
      // A read of your own accounts, kept without a permission, too.
      const own = await storage.system.executions.create(
        read(null, { fingerprint: 'f-3', kept: null, auto: approved }),
        NOW,
      );
      expect(own.execution.auto).toEqual(approved);
    });

    test('a read keeps why the assistant made it, held or released', async () => {
      const id = await permissionId();
      const purpose = 'Find the venue thread';
      const held = await storage.system.executions.create(
        read(id, { review: 'pending', purpose }),
        NOW,
      );
      expect(held.execution.purpose).toBe(purpose);
      expect(await storage.system.executions.get(held.execution.id)).toMatchObject({ purpose });
      const released = await storage.system.executions.create(
        read(id, { fingerprint: 'f-2', purpose }),
        NOW,
      );
      expect(released.execution.purpose).toBe(purpose);
      const plain = await storage.system.executions.create(read(id, { fingerprint: 'f-3' }), NOW);
      expect(plain.execution.purpose).toBeUndefined();
    });

    test('a read held for the holder waits for their answer while it is kept', async () => {
      const id = await permissionId();
      const { execution } = await storage.system.executions.create(
        read(id, { review: 'pending' }),
        NOW,
      );
      expect(execution.review).toBe('pending');
      const later = new Date(NOW.getTime() + MINUTE);
      expect(await storage.system.executions.held(OTHER, later)).toEqual([execution]);
      expect(await storage.system.executions.held(OWNER, later)).toEqual([]);
      // Not a read a record opens from until it is approved.
      const recent = () =>
        storage.system.executions.recent({
          ownerId: OWNER,
          holderId: OTHER,
          clientId: 'client-1',
          capability: 'mail.read',
          at: later,
          limit: 10,
        });
      expect(await recent()).toEqual([]);
      expect(await storage.system.executions.decide(execution.id, OWNER, true, later)).toBeNull();
      expect(
        await storage.system.executions.decide(execution.id, OTHER, true, later),
      ).toMatchObject({
        review: 'approved',
      });
      expect(await storage.system.executions.decide(execution.id, OTHER, false, later)).toBeNull();
      expect((await recent()).map((e) => e.id)).toEqual([execution.id]);
      expect(await storage.system.executions.held(OTHER, later)).toEqual([]);

      const refused = await storage.system.executions.create(
        read(id, { fingerprint: 'f-2', review: 'pending' }),
        NOW,
      );
      expect(
        await storage.system.executions.decide(refused.execution.id, OTHER, false, later),
      ).toMatchObject({ review: 'rejected' });
      const lapsed = await storage.system.executions.create(
        read(id, { fingerprint: 'f-3', review: 'pending' }),
        NOW,
      );
      const gone = new Date(NOW.getTime() + 11 * MINUTE);
      expect(await storage.system.executions.held(OTHER, gone)).toEqual([]);
      expect(
        await storage.system.executions.decide(lapsed.execution.id, OTHER, true, gone),
      ).toBeNull();
      expect(
        await storage.system.executions.decide(nothing('execution'), OTHER, true, later),
      ).toBeNull();
    });

    test('held reads expire by the accounts they read, or all of them, and can never be released', async () => {
      const id = await permissionId();
      const held = async (fingerprint: string, connectionId: Id<'connection'>) => {
        const value = kept(['m-1']);
        value.parts[0]!.connectionId = connectionId;
        return (
          await storage.system.executions.create(
            read(id, { fingerprint, kept: value, review: 'pending' }),
            NOW,
          )
        ).execution;
      };
      const one = await held('f-1', idOf('connection', 'c-1'));
      const two = await held('f-2', idOf('connection', 'c-2'));
      const done = (await storage.system.executions.create(read(id, { fingerprint: 'f-3' }), NOW))
        .execution;
      await storage.system.executions.expireHeld(id, [idOf('connection', 'c-1')], NOW);
      expect(await storage.system.executions.get(one.id)).toMatchObject({
        kept: null,
        review: 'expired',
      });
      expect(await storage.system.executions.get(two.id)).toEqual(two);
      expect(await storage.system.executions.held(OTHER, NOW)).toEqual([two]);
      expect(await storage.system.executions.decide(one.id, OTHER, true, NOW)).toBeNull();
      await storage.system.executions.expireHeld(id, null, NOW);
      expect(await storage.system.executions.held(OTHER, NOW)).toEqual([]);
      // A read released at once is not a held one.
      expect(await storage.system.executions.get(done.id)).toEqual(done);
      await storage.system.executions.expireHeld(nothing('permission'), null, NOW);
    });

    test('a read the owner checks waits for them, and one the holder checks first passes to them', async () => {
      const id = await permissionId();
      const later = new Date(NOW.getTime() + MINUTE);
      const { execution: owners } = await storage.system.executions.create(
        read(id, { review: 'pending', reviewerId: OWNER }),
        NOW,
      );
      expect(owners).toMatchObject({ review: 'pending', reviewerId: OWNER, thenOwner: false });
      expect(await storage.system.executions.held(OWNER, later)).toEqual([owners]);
      expect(await storage.system.executions.held(OTHER, later)).toEqual([]);
      expect(await storage.system.executions.decide(owners.id, OTHER, true, later)).toBeNull();
      expect(await storage.system.executions.decide(owners.id, OWNER, true, later)).toMatchObject({
        review: 'approved',
      });

      const both = await storage.system.executions.create(
        read(id, { fingerprint: 'f-2', review: 'pending', thenOwner: true }),
        NOW,
      );
      expect(both.execution).toMatchObject({ reviewerId: OTHER, thenOwner: true });
      expect(
        await storage.system.executions.decide(both.execution.id, OWNER, true, later),
      ).toBeNull();
      const passed = await storage.system.executions.decide(both.execution.id, OTHER, true, later);
      expect(passed).toMatchObject({ review: 'pending', reviewerId: OWNER, thenOwner: false });
      expect(passed!.kept).toEqual(both.execution.kept);
      expect(await storage.system.executions.held(OTHER, later)).toEqual([]);
      expect(await storage.system.executions.held(OWNER, later)).toEqual([passed]);
      expect(
        await storage.system.executions.decide(both.execution.id, OTHER, true, later),
      ).toBeNull();
      expect(
        await storage.system.executions.decide(both.execution.id, OWNER, false, later),
      ).toMatchObject({ review: 'rejected' });

      // The holder's no ends it; the owner is never asked.
      const refused = await storage.system.executions.create(
        read(id, { fingerprint: 'f-3', review: 'pending', thenOwner: true }),
        NOW,
      );
      expect(
        await storage.system.executions.decide(refused.execution.id, OTHER, false, later),
      ).toMatchObject({ review: 'rejected', reviewerId: OTHER });
      expect(await storage.system.executions.held(OWNER, later)).toEqual([]);
    });

    test("finds the holder's reads still kept of one owner's data, newest first", async () => {
      const id = await permissionId();
      const recent = (overrides = {}) =>
        storage.system.executions.recent({
          ownerId: OWNER,
          holderId: OTHER,
          clientId: 'client-1',
          capability: 'docs.find',
          at: new Date(NOW.getTime() + MINUTE),
          limit: 10,
          ...overrides,
        });
      const older = await storage.system.executions.create(
        read(id, { capability: 'docs.find', fingerprint: 'f-a' }),
        NOW,
      );
      const newer = await storage.system.executions.create(
        read(id, { capability: 'docs.find', fingerprint: 'f-b' }),
        new Date(NOW.getTime() + 1000),
      );
      // An opened record and an expired read are not where a record opens from.
      await storage.system.executions.create(
        read(id, {
          capability: 'docs.find',
          parentId: newer.execution.id,
          recordIndex: 0,
          kept: kept(['m-1']),
        }),
        NOW,
      );
      await storage.system.executions.create(
        read(id, {
          capability: 'docs.find',
          fingerprint: 'f-c',
          expiresAt: new Date(NOW.getTime() + MINUTE / 2),
        }),
        NOW,
      );
      expect((await recent()).map((e) => e.id)).toEqual([newer.execution.id, older.execution.id]);
      expect(await recent({ limit: 1 })).toEqual([newer.execution]);
      expect(await recent({ clientId: 'client-2' })).toEqual([]);
      expect(await recent({ holderId: OWNER })).toEqual([]);
      expect(await recent({ capability: 'mail.read' })).toEqual([]);
      expect(await recent({ at: new Date(NOW.getTime() + 11 * MINUTE) })).toEqual([]);
    });

    test('reads of your own accounts are kept without a permission', async () => {
      const { execution } = await storage.system.executions.create(
        read(null, { holderId: OWNER }),
        NOW,
      );
      expect(await storage.system.executions.get(execution.id)).toMatchObject({
        permissionId: null,
      });
    });

    test('share one table with writes, each seen only as what it is', async () => {
      const id = await permissionId();
      const { execution } = await storage.system.executions.create(read(id), NOW);
      const { action } = await storage.system.actions.hold(
        {
          permissionId: id,
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.read',
          key: 'f-1',
          sealed: 'sealed-input',
          requestedBy: 'client-1',
          reviewExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
        },
        NOW,
      );
      // Each view sees only its own rows, whatever kind of ID it is given.
      expect(await storage.system.actions.get(idOf('action', execution.id))).toBeNull();
      expect(await storage.system.executions.get(idOf('execution', action.id))).toBeNull();
      expect((await storage.system.actions.list({ permissionId: id })).map((a) => a.id)).toEqual([
        action.id,
      ]);
      expect(await storage.system.executions.latest(follow(id))).toEqual(execution);
      expect(
        await storage.system.actions.start(idOf('action', execution.id), OWNER, NOW),
      ).toBeNull();
      expect(
        await storage.system.executions.decide(idOf('execution', action.id), OTHER, true, NOW),
      ).toBeNull();
      await storage.system.actions.settle(id, 'expired', NOW);
      expect(await storage.system.executions.get(execution.id)).toEqual(execution);
    });

    test('go with their permission and with the people', async () => {
      const id = await permissionId();
      const { execution } = await storage.system.executions.create(read(id), NOW);
      const own = await storage.system.executions.create(read(null, { holderId: OWNER }), NOW);
      await harness.deleteUser(OTHER);
      expect(await storage.system.executions.get(execution.id)).toBeNull();
      expect(await storage.system.executions.get(own.execution.id)).not.toBeNull();
      await harness.deleteUser(OWNER);
      expect(await storage.system.executions.get(own.execution.id)).toBeNull();
    });
  });
}

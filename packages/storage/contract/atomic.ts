import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf } from '../src/index.ts';
import type { NewAuditEvent, NewPermissionRequest, Storage, Write } from '../src/index.ts';
import { type Suite, NOW, OWNER, OTHER, nothing } from './harness.ts';

/** Writes that stand together or not at all (`Storage.atomic`). */
export function atomic(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('atomic writes', () => {
    const HOUR = 3_600_000;
    const ask = (termsKey: string): NewPermissionRequest => ({
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'calendar.events',
      terms: { scope: { from: null, to: null } },
      termsKey,
      purpose: 'See your calendar',
      requestedBy: 'client-1',
      requestExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
      askedUntil: null,
    });
    const decision = { once: false, validUntil: null, connectionIds: [idOf('connection', 'c-1')] };
    // Events are never deleted, so each test names its own subject.
    const event = (subjectId: string, action = 'permission.approved'): NewAuditEvent => ({
      actorType: 'user',
      actorId: OWNER,
      action,
      subjectType: 'permission',
      subjectId,
      after: { status: 'approved' },
      at: NOW,
    });
    const events = (subjectId: string) => storage.system.audit.list({ subjectId, limit: 10 });

    test('a change and its audit event are written together, each answered in order', async () => {
      const { permission } = await storage.system.permissions.request(ask('a-1'), NOW);
      const done = await storage.atomic((tx) => [
        tx.permissions.approve(permission.id, OWNER, decision, NOW),
        tx.actions.settle(permission.id, 'expired', NOW),
        tx.audit.record(event(permission.id)),
      ]);
      expect(done).not.toBeNull();
      const [approved, settled, recorded] = done!;
      expect(approved).toMatchObject({ id: permission.id, status: 'approved' });
      expect(settled).toBeUndefined();
      expect(recorded).toBeUndefined();
      expect(await events(permission.id)).toMatchObject([{ action: 'permission.approved' }]);
    });

    test('a change that changes nothing undoes the writes before it and skips the rest', async () => {
      const { permission } = await storage.system.permissions.request(ask('a-2'), NOW);
      await storage.system.permissions.deny(permission.id, OWNER, NOW);
      const subject = crypto.randomUUID();
      expect(
        await storage.atomic((tx) => [
          tx.audit.record(event(subject, 'before.it')),
          // Already denied: approving changes nothing.
          tx.permissions.approve(permission.id, OWNER, decision, NOW),
          tx.audit.record(event(subject, 'after.it')),
        ]),
      ).toBeNull();
      expect(await events(subject)).toEqual([]);
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        status: 'denied',
      });
      // One that names no row answers the same.
      expect(
        await storage.atomic((tx) => [
          tx.permissions.revoke(nothing('permission'), OWNER, NOW),
          tx.audit.record(event(subject)),
        ]),
      ).toBeNull();
      expect(await events(subject)).toEqual([]);
    });

    test('a failure in the second statement rolls back the first', async () => {
      const { permission } = await storage.system.permissions.request(ask('a-3'), NOW);
      await expect(
        storage.atomic((tx) => [
          tx.permissions.approve(permission.id, OWNER, decision, NOW),
          // The audit trail refuses an event without an action.
          tx.audit.record({ ...event(permission.id), action: null as never }),
        ]),
      ).rejects.toThrow();
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        status: 'pending',
        decidedAt: null,
      });
      expect(await events(permission.id)).toEqual([]);
    });

    test('several changes to permissions stand together', async () => {
      const first = (await storage.system.permissions.request(ask('a-4'), NOW)).permission;
      const second = (await storage.system.permissions.request(ask('a-5'), NOW)).permission;
      await storage.system.permissions.approve(first.id, OWNER, decision, NOW);
      const later = new Date(NOW.getTime() + 1000);
      const done = await storage.atomic((tx) => [
        tx.permissions.approve(second.id, OWNER, decision, later),
        tx.permissions.revoke(first.id, OWNER, later, 'extended'),
        tx.permissions.dropConnection(OWNER, idOf('connection', 'c-9'), ['calendar.events'], later),
      ]);
      expect(done?.[1]).toMatchObject({ status: 'revoked', revokeReason: 'extended' });
      expect(done?.[2]).toEqual({ narrowed: [], revoked: [] });
      expect(await storage.system.permissions.get(second.id)).toMatchObject({ status: 'approved' });
    });

    test('runs only the writes it builds', async () => {
      const forged: Write<void> = { name: 'audit.record', args: [event(crypto.randomUUID())] };
      await expect(storage.atomic(() => [forged])).rejects.toThrow();
    });
  });
}

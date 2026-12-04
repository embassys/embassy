import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, NOW, OWNER, OTHER } from './harness.ts';

/** Staged attachment uploads and their DB-backed byte chunks. */
export function attachmentUploads(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('attachmentUploads', () => {
    const LATER = new Date(NOW.getTime() + 15 * 60_000);
    const PAST = new Date(NOW.getTime() - 1_000);

    test('creates, marks ready once, stores chunks, attaches, and removes', async () => {
      const store = storage.system.attachmentUploads;
      const created = await store.create(
        {
          ownerId: OWNER,
          clientId: 'claude',
          filename: 'report.pdf',
          mediaType: 'application/pdf',
          expectedBytes: 4096,
          expiresAt: LATER,
        },
        NOW,
      );
      expect(created.status).toBe('pending');
      expect(created.sizeBytes).toBeNull();
      expect(created.sha256).toBeNull();
      expect(created.actionId).toBeNull();
      expect(await store.get(created.id)).toEqual(created);
      expect(await store.countOpen(OWNER, NOW)).toEqual({ count: 1, bytes: 4096 });

      // Chunks stored in order and read back in order.
      await store.putChunks(created.id, ['chunk-0', 'chunk-1']);
      expect(await store.getChunks(created.id)).toEqual(['chunk-0', 'chunk-1']);

      // Mark ready succeeds once and rejects a second attempt.
      const ready = await store.markReady(created.id, { sizeBytes: 1234, sha256: 'abc123' }, NOW);
      expect(ready).toMatchObject({ status: 'ready', sizeBytes: 1234, sha256: 'abc123' });
      expect(
        await store.markReady(created.id, { sizeBytes: 999, sha256: 'def456' }, NOW),
      ).toBeNull();
      expect(await store.countOpen(OWNER, NOW)).toEqual({ count: 1, bytes: 1234 });

      // Create a held action and attach the upload to it.
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OTHER,
          holderId: OWNER,
          capability: 'email.send',
          terms: { scope: { to: ['other@example.com'] } },
          termsKey: `uploads-contract-${created.id}`,
          purpose: 'Send report',
          requestedBy: 'claude',
          requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
          askedUntil: null,
        },
        NOW,
      );
      const { action } = await storage.system.actions.hold(
        {
          permissionId: permission.id,
          ownerId: OTHER,
          holderId: OWNER,
          capability: 'email.send',
          key: `key-${created.id}`,
          sealed: 'sealed-input',
          requestedBy: 'claude',
          reviewExpiresAt: new Date(NOW.getTime() + 3_600_000),
        },
        NOW,
      );
      const extended = new Date(NOW.getTime() + 3_600_000);
      expect(await store.attach([created.id], action.id, extended, NOW)).toBe(true);
      // Re-attaching to the same action is idempotent; attaching to another fails.
      expect(await store.attach([created.id], action.id, extended, NOW)).toBe(true);
      const { action: otherAction } = await storage.system.actions.hold(
        {
          permissionId: permission.id,
          ownerId: OTHER,
          holderId: OWNER,
          capability: 'email.send',
          key: `key-other-${created.id}`,
          sealed: 'sealed-other',
          requestedBy: 'claude',
          reviewExpiresAt: extended,
        },
        NOW,
      );
      expect(await store.attach([created.id], otherAction.id, extended, NOW)).toBe(false);

      const attached = await store.listByAction(action.id);
      expect(attached).toHaveLength(1);
      expect(attached[0]).toMatchObject({
        id: created.id,
        status: 'attached',
        actionId: action.id,
        expiresAt: extended,
      });
      // Attached uploads no longer count as open unattached slots.
      expect(await store.countOpen(OWNER, NOW)).toEqual({ count: 0, bytes: 0 });

      // Deleting chunks keeps metadata; removing deletes metadata too.
      await store.deleteChunks(created.id);
      expect(await store.getChunks(created.id)).toBeNull();
      expect(await store.get(created.id)).not.toBeNull();
      await store.remove([created.id]);
      expect(await store.get(created.id)).toBeNull();
    });

    test('expired slots cannot be marked ready and appear in expiredIds', async () => {
      const store = storage.system.attachmentUploads;
      const expired = await store.create(
        {
          ownerId: OWNER,
          clientId: 'claude',
          filename: 'stale.txt',
          mediaType: 'text/plain',
          expectedBytes: 100,
          expiresAt: PAST,
        },
        NOW,
      );
      expect(await store.markReady(expired.id, { sizeBytes: 10, sha256: 'dead' }, NOW)).toBeNull();
      expect(await store.expiredIds(NOW, 10)).toContain(expired.id);
      await store.remove([expired.id]);
    });
  });
}

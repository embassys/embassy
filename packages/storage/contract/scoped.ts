import { beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER, THIRD } from './harness.ts';

/**
 * One person's view (`Storage.as`, D116): each scoped store answers and
 * changes only rows that person owns or holds, whatever IDs it is given.
 */
export function scoped(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('one person’s view', () => {
    const HOUR = 3_600_000;
    const later = new Date(NOW.getTime() + HOUR);
    beforeEach(() => harness.addUser(THIRD, 'third@example.com'));

    /** A permission OWNER gave OTHER on one account, with a held write and read. */
    async function shared() {
      const { system } = storage;
      const connection = await system.connections.save(account());
      await system.connections.addProducts(connection.id, ['calendar'], NOW);
      const { permission: asked } = await system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'calendar.events',
          terms: { scope: { from: null, to: null } },
          termsKey: 'k',
          purpose: 'See your calendar',
          requestedBy: 'client-1',
          requestExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
          askedUntil: null,
        },
        NOW,
      );
      const permission = (await system.permissions.approve(
        asked.id,
        OWNER,
        { once: false, validUntil: null, connectionIds: [connection.id] },
        NOW,
      ))!;
      const { action } = await system.actions.hold(
        {
          permissionId: permission.id,
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'calendar.create',
          key: 'write-1',
          sealed: 'sealed-input',
          requestedBy: 'client-1',
          reviewExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
        },
        NOW,
      );
      const { execution } = await system.executions.create(
        {
          ownerId: OWNER,
          holderId: OTHER,
          clientId: 'client-1',
          permissionId: permission.id,
          capability: 'calendar.events',
          fingerprint: 'f-1',
          parentId: null,
          recordIndex: null,
          kept: { input: {}, parts: [], skipped: [], order: [] },
          expiresAt: new Date(NOW.getTime() + 10 * 60_000),
          review: 'pending',
          reviewerId: OWNER,
        },
        NOW,
      );
      const link = await system.shareLinks.create(
        {
          ownerId: OWNER,
          capability: 'calendar.events',
          connectionId: connection.id,
          input: {},
          terms: {},
          tokenHash: 'hash-1',
          tokenPrefix: 'prefix-1',
          label: null,
          validFrom: NOW,
          expiresAt: new Date(NOW.getTime() + 24 * HOUR),
          maxUses: null,
        },
        NOW,
      );
      const { saved } = await system.shareLinks.save(OTHER, link.id, null, NOW);
      await system.accessLog.record({
        ownerId: OWNER,
        actor: 'client-1',
        requesterId: OTHER,
        permissionId: permission.id,
        capability: 'calendar.events',
        connectionId: connection.id,
        outcome: 'ok',
        records: 1,
        at: NOW,
      });
      return { connection, permission, action, execution, link, saved };
    }

    test('someone else sees none of it, and changes none of it', async () => {
      const { connection, permission, action, execution, link, saved } = await shared();
      const third = storage.as(THIRD);
      expect(third.userId).toBe(THIRD);
      expect(await third.connections.get(connection.id)).toBeNull();
      expect(await third.connections.list()).toEqual([]);
      expect(await third.connections.products()).toEqual([]);
      expect(await third.connections.remove(connection.id)).toBeNull();
      expect(
        await third.connections.updateProduct(
          connection.id,
          'calendar',
          { status: 'disconnected' },
          later,
        ),
      ).toBeNull();
      expect(await third.connections.removeProduct(connection.id, 'calendar')).toBeNull();

      expect(await third.permissions.get(permission.id)).toBeNull();
      expect(await third.permissions.list('owner')).toEqual([]);
      expect(await third.permissions.list('holder')).toEqual([]);
      expect(await third.permissions.revoke(permission.id, later, 'mine now')).toBeNull();
      expect(await third.permissions.setConnections(permission.id, [], later)).toBeNull();
      expect(await third.permissions.endSooner(permission.id, later, NOW)).toBeNull();
      expect(await third.permissions.checkEach(permission.id, later)).toBeNull();
      expect(await third.permissions.shareFewer(permission.id, ['id'], later)).toBeNull();
      expect(
        await third.permissions.dropConnection(connection.id, ['calendar.events'], later),
      ).toEqual({ narrowed: [], revoked: [] });
      expect(
        await third.permissions.setAssistant(permission.id, 'claude', 'blocked', null, later),
      ).toBe(false);
      expect(await third.permissions.assistants([permission.id])).toEqual([]);

      expect(await third.actions.get(action.id)).toBeNull();
      expect(await third.actions.list('owner', 'pending_review')).toEqual([]);
      expect(await third.actions.start(action.id, later)).toBeNull();
      expect(await third.actions.reject(action.id, later)).toBeNull();
      expect(await third.executions.get(execution.id)).toBeNull();
      expect(await third.executions.held(NOW)).toEqual([]);
      expect(await third.executions.decide(execution.id, true, NOW)).toBeNull();

      expect(await third.shareLinks.get(link.id)).toBeNull();
      expect(await third.shareLinks.list()).toEqual([]);
      expect(await third.shareLinks.revoke(link.id, later, null)).toBeNull();
      expect(await third.shareLinks.saved(saved.id)).toBeNull();
      expect(await third.shareLinks.renameSaved(saved.id, 'mine')).toBeNull();
      expect(await third.shareLinks.removeSaved(saved.id)).toBe(false);

      expect(await third.accessLog.list()).toEqual([]);
      expect(await third.accessLog.asked()).toEqual([]);
      expect(await third.accessLog.page('owner', { limit: 10 })).toEqual([]);
      expect(
        await third.accessLog.page('holder', { permissionId: permission.id, limit: 10 }),
      ).toEqual([]);
      expect(await third.accessLog.lastUsesOn([permission.id])).toEqual(new Map());
      expect(await third.badge(NOW)).toBe(0);

      // Everything is still there, unchanged, for the people it belongs to.
      expect(await storage.system.permissions.get(permission.id)).toEqual(permission);
      expect(await storage.system.connections.get(connection.id)).toEqual(connection);
      expect(await storage.system.shareLinks.get(link.id)).toEqual(link);
      expect(await storage.system.permissions.assistants([permission.id])).toEqual([]);
    });

    test('each side sees what is theirs', async () => {
      const { connection, permission, action, execution, link, saved } = await shared();
      const owner = storage.as(OWNER);
      const holder = storage.as(OTHER);
      expect(await owner.connections.get(connection.id)).toEqual(connection);
      expect(await holder.connections.get(connection.id)).toBeNull();
      expect(await owner.permissions.get(permission.id)).toEqual(permission);
      expect(await holder.permissions.get(permission.id)).toEqual(permission);
      expect((await owner.permissions.list('owner')).map((p) => p.id)).toEqual([permission.id]);
      expect(await owner.permissions.list('holder')).toEqual([]);
      expect((await holder.permissions.list('holder')).map((p) => p.id)).toEqual([permission.id]);
      expect(await owner.actions.get(action.id)).toEqual(action);
      expect(await holder.actions.get(action.id)).toEqual(action);
      expect((await holder.actions.list('holder', 'pending_review')).map((a) => a.id)).toEqual([
        action.id,
      ]);
      // The owner checks the read; the holder sees it but cannot decide it.
      expect(await holder.executions.get(execution.id)).toMatchObject({ id: execution.id });
      expect(await holder.executions.decide(execution.id, true, NOW)).toBeNull();
      expect((await owner.executions.held(NOW)).map((e) => e.id)).toEqual([execution.id]);
      expect(await owner.shareLinks.get(link.id)).toEqual(link);
      expect(await holder.shareLinks.get(link.id)).toBeNull();
      expect(await holder.shareLinks.saved(saved.id)).toEqual(saved);
      expect(await owner.shareLinks.saved(saved.id)).toBeNull();
      expect(await owner.accessLog.list()).toHaveLength(1);
      expect(await holder.accessLog.asked()).toHaveLength(1);
      expect(await owner.accessLog.page('owner', { limit: 10 })).toHaveLength(1);
      expect(await owner.accessLog.page('holder', { limit: 10 })).toEqual([]);
      expect(await holder.accessLog.page('holder', { counterpart: OWNER, limit: 10 })).toHaveLength(
        1,
      );
      expect((await holder.accessLog.lastUsesOn([permission.id])).size).toBe(1);
      expect(await owner.badge(NOW)).toBe(2);

      // Only the holder sets their assistants, and only the owner changes the permission.
      expect(
        await owner.permissions.setAssistant(permission.id, 'claude', 'blocked', null, later),
      ).toBe(false);
      expect(
        await holder.permissions.setAssistant(permission.id, 'claude', 'blocked', null, later),
      ).toBe(true);
      expect(await holder.permissions.assistants([permission.id])).toHaveLength(1);
      expect(await owner.permissions.assistants([permission.id])).toEqual([]);
      expect(await holder.permissions.checkEach(permission.id, later)).toBeNull();
      expect(await owner.permissions.checkEach(permission.id, later)).toMatchObject({
        terms: { before_release: true },
      });
      // Either side may end it, with the person as who ended it.
      expect(await holder.permissions.revoke(permission.id, later, 'done')).toMatchObject({
        status: 'revoked',
        endedBy: OTHER,
        revokeReason: 'done',
      });
    });

    test('changes go to the person’s own rows, with the arguments in one order', async () => {
      const { connection, action, link, saved } = await shared();
      const owner = storage.as(OWNER);
      const holder = storage.as(OTHER);
      expect(await holder.actions.reject(action.id, later)).toBeNull();
      expect(await owner.actions.reject(action.id, later)).toMatchObject({ status: 'rejected' });
      expect(await holder.shareLinks.renameSaved(saved.id, 'Accounts')).toMatchObject({
        nickname: 'Accounts',
      });
      expect(await owner.shareLinks.revoke(link.id, later, 'enough')).toMatchObject({
        status: 'revoked',
      });
      expect(
        await owner.connections.updateProduct(
          connection.id,
          'calendar',
          { visibleOnProfile: true },
          later,
        ),
      ).toMatchObject({ visibleOnProfile: true });
      await owner.nicknames.set(OTHER, 'Sam');
      expect(await owner.nicknames.find('sam')).toEqual([OTHER]);
      expect(await storage.as(THIRD).nicknames.list()).toEqual([]);
      await holder.assistantCredentials.revoke('client-1', later);
      expect(await holder.assistantCredentials.get('client-1')).toMatchObject({ revokedAt: later });
      expect(await owner.assistantCredentials.get('client-1')).toBeNull();
      expect((await owner.connections.remove(connection.id))?.id).toBe(connection.id);
      expect(await owner.connections.list()).toEqual([]);
    });
  });
}

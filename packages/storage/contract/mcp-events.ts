import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf, type McpSubscription, type Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OTHER, nothing } from './harness.ts';

/** MCP event subscriptions and their deliveries. */
export function mcpEvents(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('mcp events', () => {
    const MINUTE = 60_000;
    const subscription = (over: Partial<McpSubscription> & { secret?: string } = {}) => ({
      id: idOf('mcpSubscription', crypto.randomUUID()),
      userId: OTHER,
      clientId: 'client-1',
      eventName: 'permission.updated' as const,
      resourceId: idOf('permission', 'request-1'),
      permissionId: idOf('permission', 'request-1'),
      callbackUrl: 'https://hooks.example/1',
      secret: 'sealed',
      verifiedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 60 * MINUTE),
      stoppedAt: null,
      observedStatus: null,
      checkedAt: NOW,
      ...over,
    });

    test('saved by ID, counted while live, found by resource or permission', async () => {
      const one = await storage.system.mcpSubscriptions.save(subscription(), NOW);
      expect(await storage.system.mcpSubscriptions.get(one.id)).toEqual({ ...one, createdAt: NOW });
      const later = new Date(NOW.getTime() + MINUTE);
      const again = await storage.system.mcpSubscriptions.save(
        { ...subscription({ id: one.id, secret: 'new' }) },
        later,
      );
      // Saving again replaces it and keeps when it was made; only `secret` reads its secret.
      expect(again).toMatchObject({ id: one.id, createdAt: NOW });
      expect(again).not.toHaveProperty('secret');
      expect(await storage.system.mcpSubscriptions.secret(one.id)).toBe('new');
      expect(await storage.system.mcpSubscriptions.secret(nothing('mcpSubscription'))).toBeNull();
      const read = await storage.system.mcpSubscriptions.save(
        subscription({
          eventName: 'execution.updated',
          resourceId: idOf('execution', 'run-1'),
          permissionId: idOf('permission', 'request-1'),
        }),
        NOW,
      );
      await storage.system.mcpSubscriptions.save(
        subscription({
          resourceId: idOf('permission', 'request-2'),
          permissionId: idOf('permission', 'request-2'),
          clientId: 'client-2',
        }),
        NOW,
      );
      await storage.system.mcpSubscriptions.save(
        subscription({ expiresAt: new Date(NOW.getTime() - 1) }),
        NOW,
      );
      expect(await storage.system.mcpSubscriptions.live(OTHER, 'client-1', NOW)).toBe(2);
      expect(
        (await storage.system.mcpSubscriptions.list(OTHER, 'client-1', NOW))
          .map((r) => r.id)
          .sort(),
      ).toEqual([one.id, read.id].sort());
      expect(
        (
          await storage.system.mcpSubscriptions.watching(
            {
              resourceId: idOf('permission', 'request-1'),
              permissionId: idOf('permission', 'request-1'),
            },
            NOW,
          )
        )
          .map((r) => r.id)
          .sort(),
      ).toEqual([one.id, read.id].sort());
      expect(
        (
          await storage.system.mcpSubscriptions.watching(
            { resourceId: idOf('execution', 'run-1'), permissionId: null },
            NOW,
          )
        ).map((r) => r.id),
      ).toEqual([read.id]);
      expect(await storage.system.mcpSubscriptions.due(NOW, 10)).toHaveLength(3);
      expect(await storage.system.mcpSubscriptions.get(nothing('mcpSubscription'))).toBeNull();
    });

    test('a status is new once, and stopping ends what was not sent', async () => {
      const one = await storage.system.mcpSubscriptions.save(subscription(), NOW);
      const later = new Date(NOW.getTime() + MINUTE);
      expect(await storage.system.mcpSubscriptions.observe(one.id, 'pending', NOW)).toBe(true);
      expect(await storage.system.mcpSubscriptions.observe(one.id, 'pending', later)).toBe(false);
      expect(await storage.system.mcpSubscriptions.get(one.id)).toMatchObject({
        observedStatus: 'pending',
        checkedAt: later,
      });
      expect(await storage.system.mcpSubscriptions.observe(one.id, 'active', later)).toBe(true);
      const event = await storage.system.mcpDeliveries.queue(
        { id: idOf('mcpDelivery', crypto.randomUUID()), subscriptionId: one.id, body: '{"a":1}' },
        NOW,
      );
      expect(event).toMatchObject({ attempts: 0, nextAttemptAt: NOW, finishedAt: null });
      expect(await storage.system.mcpSubscriptions.stop(one.id, later)).toBe(true);
      expect(await storage.system.mcpSubscriptions.stop(one.id, later)).toBe(false);
      expect(await storage.system.mcpDeliveries.claim(later, later, 10)).toEqual([]);
      expect(await storage.system.mcpSubscriptions.live(OTHER, 'client-1', later)).toBe(0);
    });

    test('a delivery is leased while sent, tried again when due, and finished once', async () => {
      const one = await storage.system.mcpSubscriptions.save(subscription(), NOW);
      const event = await storage.system.mcpDeliveries.queue(
        { id: idOf('mcpDelivery', crypto.randomUUID()), subscriptionId: one.id, body: '{"a":1}' },
        NOW,
      );
      const lease = new Date(NOW.getTime() + 30_000);
      expect(await storage.system.mcpDeliveries.claim(NOW, lease, 10)).toMatchObject([
        { id: event.id, attempts: 1, nextAttemptAt: lease, body: '{"a":1}' },
      ]);
      expect(await storage.system.mcpDeliveries.claim(NOW, lease, 10)).toEqual([]);
      const retry = new Date(NOW.getTime() + MINUTE);
      await storage.system.mcpDeliveries.retry(event.id, retry);
      expect(await storage.system.mcpDeliveries.claim(retry, lease, 10)).toMatchObject([
        { attempts: 2 },
      ]);
      await storage.system.mcpDeliveries.finish(event.id, retry);
      expect(
        await storage.system.mcpDeliveries.claim(new Date(retry.getTime() + MINUTE), lease, 10),
      ).toEqual([]);
    });

    test('the sweep removes subscriptions a week after they end, with their queue', async () => {
      const DAY = 24 * 60 * MINUTE;
      const old = await storage.system.mcpSubscriptions.save(
        subscription({ expiresAt: new Date(NOW.getTime() - 8 * DAY) }),
        NOW,
      );
      await storage.system.mcpDeliveries.queue(
        { id: idOf('mcpDelivery', crypto.randomUUID()), subscriptionId: old.id, body: '{}' },
        NOW,
      );
      const live = await storage.system.mcpSubscriptions.save(subscription(), NOW);
      const sent = await storage.system.mcpDeliveries.queue(
        { id: idOf('mcpDelivery', crypto.randomUUID()), subscriptionId: live.id, body: '{}' },
        NOW,
      );
      await storage.system.mcpDeliveries.finish(sent.id, new Date(NOW.getTime() - 8 * DAY));
      const report = await storage.system.cleanup.sweep(NOW, 10);
      expect(report).toMatchObject({ mcpSubscriptions: 1, mcpDeliveries: 1 });
      expect(await storage.system.mcpSubscriptions.get(old.id)).toBeNull();
      expect(await storage.system.mcpSubscriptions.get(live.id)).not.toBeNull();
    });

    test('go with the person', async () => {
      const one = await storage.system.mcpSubscriptions.save(subscription(), NOW);
      await harness.deleteUser(OTHER);
      expect(await storage.system.mcpSubscriptions.get(one.id)).toBeNull();
    });
  });
}

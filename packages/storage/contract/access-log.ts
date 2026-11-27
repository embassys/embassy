import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER, THIRD } from './harness.ts';

/** The access log. */
export function accessLog(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('access log', () => {
    test('records entries and lists the owner’s newest first', async () => {
      const saved = await storage.system.connections.save(account());
      const entry = {
        ownerId: OWNER,
        actor: 'client-1',
        capability: 'calendar.events',
        connectionId: saved.id,
        outcome: 'ok',
        records: 3,
      };
      await storage.system.accessLog.record(entry);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await storage.system.accessLog.record({
        ...entry,
        connectionId: null,
        outcome: 'not_connected',
        records: null,
      });
      await storage.system.accessLog.record({ ...entry, ownerId: OTHER, connectionId: null });

      const log = await storage.system.accessLog.list(OWNER);
      expect(log.map((e) => e.outcome)).toEqual(['not_connected', 'ok']);
      expect(log[1]).toMatchObject(entry);
      expect(log[1]!.at).toBeInstanceOf(Date);
      // Entries that say nothing of what they were or returned keep none.
      expect(log[1]).toMatchObject({ action: null, fields: null });
      expect(await storage.system.accessLog.list(OWNER, { limit: 1 })).toHaveLength(1);
    });

    test('keeps what each use was and the parts it returned', async () => {
      const base = {
        ownerId: OWNER,
        actor: 'client-1',
        capability: 'email.search',
        connectionId: null,
        outcome: 'ok',
        records: 1,
      };
      await storage.system.accessLog.record({
        ...base,
        action: 'query',
        fields: ['id', 'from', 'subject'],
        at: NOW,
      });
      await storage.system.accessLog.record({
        ...base,
        action: 'download',
        fields: ['attachment'],
        at: new Date(NOW.getTime() + 1),
      });
      await storage.system.accessLog.record({
        ...base,
        capability: 'email.send',
        action: 'execute',
        fields: [],
        at: new Date(NOW.getTime() + 2),
      });
      const log = await storage.system.accessLog.list(OWNER);
      expect(log.map((e) => [e.action, e.fields])).toEqual([
        ['execute', []],
        ['download', ['attachment']],
        ['query', ['id', 'from', 'subject']],
      ]);
    });

    test('lists entries of the same time in the order they were recorded, newest first', async () => {
      const entry = {
        ownerId: OWNER,
        actor: 'client-1',
        capability: 'calendar.events',
        connectionId: null,
        records: 1,
        at: NOW,
      };
      for (const outcome of ['first', 'second', THIRD, 'fourth', 'fifth'])
        await storage.system.accessLog.record({ ...entry, outcome });
      expect((await storage.system.accessLog.list(OWNER)).map((e) => e.outcome)).toEqual([
        'fifth',
        'fourth',
        THIRD,
        'second',
        'first',
      ]);
    });

    test('an entry recorded without a time is at the storage’s clock', async () => {
      harness.setNow(NOW);
      await storage.system.accessLog.record({
        ownerId: OWNER,
        actor: 'client-1',
        capability: 'calendar.events',
        connectionId: null,
        outcome: 'ok',
        records: 1,
      });
      expect((await storage.system.accessLog.list(OWNER))[0]?.at).toEqual(NOW);
    });

    test('keeps entries when their connection is removed', async () => {
      const saved = await storage.system.connections.save(account());
      await storage.system.accessLog.record({
        ownerId: OWNER,
        actor: 'app',
        capability: 'calendar.events',
        connectionId: saved.id,
        outcome: 'ok',
        records: 0,
      });
      await storage.system.connections.remove(OWNER, saved.id);
      const [entry] = await storage.system.accessLog.list(OWNER);
      expect(entry?.connectionId).toBeNull();
    });
  });
}

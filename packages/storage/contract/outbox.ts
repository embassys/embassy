import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, NOW, OWNER } from './harness.ts';

/** Rows the access log or the audit trail could not take, kept for the job (D245). */
export function eventOutbox(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('event outbox', () => {
    const MINUTE = 60_000;
    const entry = {
      ownerId: OWNER,
      actor: 'client-1',
      capability: 'mail.send',
      connectionId: null,
      outcome: 'ok',
      records: null,
      at: new Date(NOW.getTime() - MINUTE),
    };
    const event = {
      actorType: 'user' as const,
      actorId: OWNER,
      action: 'execution.dispatched',
      subjectType: 'execution',
      subjectId: 'e-1',
      after: { status: 'running' },
      at: new Date(NOW.getTime() - 2 * MINUTE),
    };

    test('keeps rows as they were, with their times, oldest due first', async () => {
      const outbox = storage.system.eventOutbox;
      expect(await outbox.due(NOW, 10)).toEqual([]);
      expect(await outbox.count()).toBe(0);
      await outbox.add({ kind: 'access', entry }, NOW);
      await outbox.add({ kind: 'audit', event }, new Date(NOW.getTime() - MINUTE));
      const due = await outbox.due(NOW, 10);
      expect(due.map((d) => d.row)).toEqual([
        { kind: 'audit', event },
        { kind: 'access', entry },
      ]);
      expect(due.every((d) => d.attempts === 0)).toBe(true);
      expect(await outbox.count()).toBe(2);
      expect(await outbox.due(NOW, 1)).toHaveLength(1);
      // Not due before it was kept.
      expect(await outbox.due(new Date(NOW.getTime() - 2 * MINUTE), 10)).toEqual([]);
    });

    test('a row tried again later waits until then; one written goes', async () => {
      const outbox = storage.system.eventOutbox;
      await outbox.add({ kind: 'access', entry: { ...entry, outcome: 'later' } }, NOW);
      const [kept] = (await outbox.due(NOW, 10)).filter(
        (d) => d.row.kind === 'access' && d.row.entry.outcome === 'later',
      );
      await outbox.defer(kept!.id, new Date(NOW.getTime() + 5 * MINUTE));
      expect((await outbox.due(NOW, 10)).map((d) => d.id)).not.toContain(kept!.id);
      const again = (await outbox.due(new Date(NOW.getTime() + 5 * MINUTE), 10)).find(
        (d) => d.id === kept!.id,
      );
      expect(again).toMatchObject({ attempts: 1 });
      const before = await outbox.count();
      await outbox.remove(kept!.id);
      expect(await outbox.count()).toBe(before - 1);
    });
  });
}

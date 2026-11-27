import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf } from '../src/index.ts';
import type { NewAuditEvent, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OWNER, OTHER } from './harness.ts';

/** The audit trail. */
export function audit(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('audit events', () => {
    // Events are never deleted, so each test names its own subject.
    const event = (subjectId: string, overrides: Partial<NewAuditEvent> = {}): NewAuditEvent => ({
      actorType: 'user',
      actorId: OWNER,
      action: 'permission.narrowed',
      subjectType: 'permission',
      subjectId,
      before: { valid_until: null },
      after: { valid_until: '2026-10-18T12:00:00.000Z' },
      traceId: 'trace-1',
      at: NOW,
      ...overrides,
    });

    test('appends events and lists them newest first, by subject, actor and action', async () => {
      const subject = crypto.randomUUID();
      const actor = `actor-${subject}`;
      await storage.system.audit.record(event(subject));
      await storage.system.audit.record(
        event(subject, {
          actorId: actor,
          action: 'permission.accounts_changed',
          before: { connector_ids: [idOf('connection', 'c-1')] },
          after: { connector_ids: [idOf('connection', 'c-1'), idOf('connection', 'c-2')] },
          traceId: null,
          at: new Date(NOW.getTime() + 1000),
        }),
      );
      await storage.system.audit.record(
        event(subject, {
          actorType: 'system',
          actorId: null,
          action: 'execution.succeeded',
          subjectType: 'execution',
          before: null,
          after: { status: 'succeeded' },
          at: new Date(NOW.getTime() + 2000),
        }),
      );
      const listed = await storage.system.audit.list({
        subjectType: 'permission',
        subjectId: subject,
        limit: 10,
      });
      expect(listed.map((e) => e.action)).toEqual([
        'permission.accounts_changed',
        'permission.narrowed',
      ]);
      expect(listed[1]).toEqual({
        id: expect.any(Number),
        occurredAt: NOW,
        actorType: 'user',
        actorId: OWNER,
        action: 'permission.narrowed',
        subjectType: 'permission',
        subjectId: subject,
        before: { valid_until: null },
        after: { valid_until: '2026-10-18T12:00:00.000Z' },
        traceId: 'trace-1',
        ipHash: null,
      });
      expect(listed[0]!.id).toBeGreaterThan(listed[1]!.id);
      expect(await storage.system.audit.list({ actorId: actor, limit: 10 })).toEqual([listed[0]]);
      expect(
        await storage.system.audit.list({
          subjectId: subject,
          action: 'execution.succeeded',
          limit: 10,
        }),
      ).toMatchObject([{ actorType: 'system', actorId: null, subjectType: 'execution' }]);
      expect(await storage.system.audit.list({ subjectId: subject, limit: 1 })).toMatchObject([
        { action: 'execution.succeeded' },
      ]);
    });

    test('an event recorded without a time is at the storage’s clock', async () => {
      const subject = crypto.randomUUID();
      const at = new Date(NOW.getTime() + 5000);
      harness.setNow(at);
      await storage.system.audit.record(event(subject, { at: undefined }));
      expect(await storage.system.audit.list({ subjectId: subject, limit: 1 })).toMatchObject([
        { occurredAt: at },
      ]);
    });

    test('outlive the people they name', async () => {
      const subject = crypto.randomUUID();
      await storage.system.audit.record(event(subject, { actorId: OTHER }));
      await harness.deleteUser(OTHER);
      expect(await storage.system.audit.list({ subjectId: subject, limit: 10 })).toMatchObject([
        { actorId: OTHER },
      ]);
    });
  });
}

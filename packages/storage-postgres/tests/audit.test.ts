/** The database itself keeps `audit_events` append-only: it refuses updates and deletes. */
import { sql } from 'drizzle-orm';
import { expect, test } from 'vite-plus/test';
import { testStorage } from '../testing/index.ts';

test('audit events cannot be changed or deleted', async () => {
  const harness = await testStorage();
  const { db, storage } = harness;
  try {
    await storage.system.audit.record({
      actorType: 'system',
      actorId: null,
      action: 'identity.linked',
      subjectType: 'user',
      subjectId: 'u-1',
    });
    await expect(db.execute(sql`update audit_events set action = 'x'`)).rejects.toThrow();
    await expect(db.execute(sql`delete from audit_events`)).rejects.toThrow();
    expect(await storage.system.audit.list({ limit: 10 })).toMatchObject([
      { action: 'identity.linked' },
    ]);
  } finally {
    await harness.close();
  }
}, 60_000);

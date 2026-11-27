/** The database itself keeps `audit_events` append-only: it refuses updates and deletes. */
import { applyD1Migrations, env } from 'cloudflare:test';
import { expect, test } from 'vite-plus/test';
import { createDatabase, d1Storage } from '../src/index.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      AUDIT_DB: D1Database;
    }
  }
}

test('audit events cannot be changed or deleted', async () => {
  await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  const storage = d1Storage(createDatabase(env.AUDIT_DB));
  await storage.system.audit.record({
    actorType: 'system',
    actorId: null,
    action: 'identity.linked',
    subjectType: 'user',
    subjectId: 'u-1',
  });
  await expect(env.AUDIT_DB.prepare("update audit_events set action = 'x'").run()).rejects.toThrow(
    /append-only/,
  );
  await expect(env.AUDIT_DB.prepare('delete from audit_events').run()).rejects.toThrow(
    /append-only/,
  );
  expect(await storage.system.audit.list({ limit: 10 })).toMatchObject([
    { action: 'identity.linked' },
  ]);
});

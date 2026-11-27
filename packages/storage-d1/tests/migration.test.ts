/**
 * Migration 0012 moves `executions` and `actions` into the one table
 * `template_executions`: a database migrated to 0011 with rows in both reads
 * them back the same after it.
 */
import { applyD1Migrations, env } from 'cloudflare:test';
import { expectMovedRows, MOVED, OTHER, OWNER } from '@embassys/storage/contract';
import { expect, test } from 'vite-plus/test';
import { createDatabase, d1Storage } from '../src/index.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      MIGRATION_DB: D1Database;
    }
  }
}

test('reads and writes move into one table and read the same', async () => {
  const db = env.MIGRATION_DB;
  const old = env.TEST_MIGRATIONS.filter((m) => m.name < '0012');
  expect(old.length).toBeLessThan(env.TEST_MIGRATIONS.length);
  await applyD1Migrations(db, old);
  const storage = d1Storage(createDatabase(db));
  for (const id of ['owner', 'other'])
    await db
      .prepare(
        'insert into user (id, email, name, email_verified, created_at, updated_at) values (?, ?, ?, 0, 0, 0)',
      )
      .bind(id, `${id}@example.com`, id)
      .run();
  const { permission } = await storage.system.permissions.request(
    {
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'mail.read',
      terms: {},
      termsKey: 'k',
      purpose: 'Read email',
      requestedBy: 'client-1',
      requestExpiresAt: MOVED.expiresAt,
      askedUntil: null,
    },
    MOVED.at,
  );
  const at = MOVED.at.getTime();
  for (const read of MOVED.reads)
    await db
      .prepare(
        `insert into executions (id, owner_id, holder_id, client_id, permission_id, capability,
          fingerprint, parent_id, record_index, kept, review, created_at, expires_at)
        values (?, 'owner', 'other', 'client-1', ?, 'mail.read', 'f-1', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        read.id,
        permission.id,
        read.parent,
        read.parent ? 0 : null,
        read.kept ? JSON.stringify(MOVED.kept) : null,
        read.review,
        at,
        MOVED.expiresAt.getTime(),
      )
      .run();
  for (const write of MOVED.writes)
    await db
      .prepare(
        `insert into actions (id, permission_id, owner_id, holder_id, capability, key, sealed,
          status, receipt, requested_by, holder_check, created_at, review_expires_at, decided_at)
        values (?, ?, 'owner', 'other', 'mail.send', ?, ?, ?, ?, 'client-1', ?, ?, ?, ?)`,
      )
      .bind(
        write.id,
        permission.id,
        write.key,
        write.sealed,
        write.status,
        write.receipt ? JSON.stringify(write.receipt) : null,
        write.holderCheck ? 1 : 0,
        at,
        MOVED.expiresAt.getTime(),
        write.decided ? at : null,
      )
      .run();

  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await expectMovedRows(storage, permission.id);
});

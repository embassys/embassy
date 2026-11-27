/**
 * Migration 0030 (D187) adds `own_access` and `shared_access` and leaves
 * per-permission exceptions as they were, for the server to carry over.
 */
import { applyD1Migrations, env } from 'cloudflare:test';
import { expectOwnLimitsAfter, ownLimitsBefore } from '@embassys/storage/contract';
import { expect, test } from 'vite-plus/test';
import { createDatabase, d1Storage } from '../src/index.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      OWN_ACCESS_DB: D1Database;
    }
  }
}

test('per-permission exceptions wait to be carried over to own_access and shared_access', async () => {
  const db = env.OWN_ACCESS_DB;
  const old = env.TEST_MIGRATIONS.filter((m) => m.name < '0030');
  expect(old.length).toBeLessThan(env.TEST_MIGRATIONS.length);
  await applyD1Migrations(db, old);
  for (const id of ['owner', 'other'])
    await db
      .prepare(
        'insert into user (id, email, name, email_verified, created_at, updated_at) values (?, ?, ?, 0, 0, 0)',
      )
      .bind(id, `${id}@example.com`, id)
      .run();
  // Today's code writes the refresh lease's columns (0041, D246) with every
  // connection: they are added for the old schema's writes, and dropped
  // before migrating on, which adds them again.
  const lease = ['refresh_holder text', 'refresh_until integer'];
  for (const column of lease) await db.prepare(`alter table connections add ${column}`).run();
  const storage = d1Storage(createDatabase(db));
  const ids = await ownLimitsBefore(storage, async (permissionId, clientId, state, accounts) => {
    await db
      .prepare(
        'insert into permission_assistants (permission_id, client_id, state, connection_ids, updated_at) values (?, ?, ?, ?, 0)',
      )
      .bind(permissionId, clientId, state, accounts ? JSON.stringify(accounts) : null)
      .run();
  });
  for (const column of lease)
    await db.prepare(`alter table connections drop column ${column.split(' ')[0]}`).run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await expectOwnLimitsAfter(storage, ids);
});

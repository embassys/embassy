/**
 * Migration 0012 moves `executions` and `actions` into the one table
 * `template_executions`: a database migrated to 0011 with rows in both reads
 * them back the same after it.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { expectMovedRows, MOVED, OTHER, OWNER } from '@embassys/storage/contract';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { expect, test } from 'vite-plus/test';
import * as schema from '../src/schema/index.ts';
import { postgresStorage } from '../src/storage.ts';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

/** The migrations folder as it was before `tag`. */
function before(tag: string): string {
  const folder = mkdtempSync(join(tmpdir(), 'embassy-migrations-'));
  cpSync(migrationsFolder, folder, { recursive: true });
  const path = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  expect(at).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(path, JSON.stringify(journal));
  return folder;
}

test('reads and writes move into one table and read the same', async () => {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  const old = before('0012_one_table');
  try {
    await migrate(db, { migrationsFolder: old });
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
  const storage = postgresStorage(db);
  for (const id of ['owner', 'other'])
    await db.execute(
      sql`insert into "user" (id, email, name) values (${id}, ${id + '@example.com'}, ${id})`,
    );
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
  for (const read of MOVED.reads)
    await db.execute(sql`
      insert into executions (id, owner_id, holder_id, client_id, permission_id, capability,
        fingerprint, parent_id, record_index, kept, review, created_at, expires_at)
      values (${read.id}, 'owner', 'other', 'client-1', ${permission.id}, 'mail.read', 'f-1',
        ${read.parent}, ${read.parent ? 0 : null},
        ${read.kept ? JSON.stringify(MOVED.kept) : null}::jsonb, ${read.review},
        ${MOVED.at.toISOString()}, ${MOVED.expiresAt.toISOString()})`);
  for (const write of MOVED.writes)
    await db.execute(sql`
      insert into actions (id, permission_id, owner_id, holder_id, capability, key, sealed, status,
        receipt, requested_by, holder_check, created_at, review_expires_at, decided_at)
      values (${write.id}, ${permission.id}, 'owner', 'other', 'mail.send', ${write.key},
        ${write.sealed}, ${write.status},
        ${write.receipt ? JSON.stringify(write.receipt) : null}::jsonb, 'client-1',
        ${write.holderCheck}, ${MOVED.at.toISOString()}, ${MOVED.expiresAt.toISOString()},
        ${write.decided ? MOVED.at.toISOString() : null})`);

  await migrate(db, { migrationsFolder });
  await expectMovedRows(storage, permission.id);
  await client.close();
}, 60_000);

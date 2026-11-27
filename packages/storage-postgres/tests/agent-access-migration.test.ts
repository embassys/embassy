/**
 * Migration 0030 (D187) adds `own_access` and `shared_access` and leaves
 * per-permission exceptions as they were, for the server to carry over.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { expectOwnLimitsAfter, ownLimitsBefore } from '@embassys/storage/contract';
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

test('per-permission exceptions wait to be carried over to own_access and shared_access', async () => {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  const old = before('0030_agent_access');
  try {
    await migrate(db, { migrationsFolder: old });
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
  for (const id of ['owner', 'other'])
    await db.execute(
      sql`insert into "user" (id, email, name) values (${id}, ${id + '@example.com'}, ${id})`,
    );
  // Today's code writes the refresh lease's columns (0041, D246) with every
  // connection: they are added for the old schema's writes, and dropped
  // before migrating on, which adds them again.
  const lease = ['refresh_holder text', 'refresh_until timestamp with time zone'];
  for (const column of lease)
    await db.execute(sql.raw(`alter table connections add column ${column}`));
  const storage = postgresStorage(db);
  const ids = await ownLimitsBefore(storage, async (permissionId, clientId, state, accounts) => {
    await db.execute(sql`
      insert into permission_assistants (permission_id, client_id, state, connection_ids, updated_at)
      values (${permissionId}, ${clientId}, ${state},
        ${
          accounts
            ? sql`array[${sql.join(
                accounts.map((a) => sql`${a}`),
                sql`, `,
              )}]::text[]`
            : null
        },
        now())`);
  });
  for (const column of lease)
    await db.execute(sql.raw(`alter table connections drop column ${column.split(' ')[0]}`));
  await migrate(db, { migrationsFolder });
  await expectOwnLimitsAfter(storage, ids);
  await client.close();
}, 60_000);

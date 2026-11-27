/**
 * Every migration from 0030 on only adds, so the previous release runs on the
 * new schema and a server can roll back by deploying it (D179). A migration
 * that must break this is named here with the reason it is safe, such as
 * dropping a column the previous release no longer uses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrationsThatBreak } from '@embassys/storage/contract';
import { expect, test } from 'vite-plus/test';

const folder = new URL('../drizzle/', import.meta.url);

/** Migrations that may break the rule, by name, with the reason. */
const ALLOWED: Record<string, string> = {
  // D223: it drops NOT NULL from `passkey_id` on `device_keys` and `device_joins`, keeping
  // every row. The previous release always writes a passkey and never reads
  // the column, so it runs on the new schema; it lists an app's device as a device.
  '0039_app_devices': 'passkey_id may be null; the previous release always sets it',
};

test('Postgres migrations only add (D179)', () => {
  const migrations = readdirSync(fileURLToPath(folder))
    .filter((file) => file.endsWith('.sql'))
    .map((file) => ({
      name: file.replace(/\.sql$/, ''),
      sql: readFileSync(new URL(file, folder), 'utf8'),
    }));
  expect(migrations.length).toBeGreaterThan(29);
  expect(migrationsThatBreak(migrations, 30, ALLOWED)).toEqual({});
});

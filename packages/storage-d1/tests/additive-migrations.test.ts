/**
 * Every migration from 0030 on only adds, so the previous release runs on the
 * new schema and a server can roll back by deploying it (D179). A migration
 * that must break this is named here with the reason it is safe, such as
 * dropping a column the previous release no longer uses. D1 rebuilds a table
 * to change it, which drops and renames, so such a rebuild is named here too.
 */
import { env } from 'cloudflare:test';
import { migrationsThatBreak } from '@embassys/storage/contract';
import { expect, test } from 'vite-plus/test';

/** Migrations that may break the rule, by name, with the reason. */
const ALLOWED: Record<string, string> = {
  // D223: it rebuilds the tables to drop NOT NULL from `passkey_id` on `device_keys` and `device_joins`, keeping
  // every row. The previous release always writes a passkey and never reads
  // the column, so it runs on the new schema; it lists an app's device as a device.
  '0039_app_devices': 'passkey_id may be null; the previous release always sets it',
};

test('D1 migrations only add (D179)', () => {
  const migrations = env.TEST_MIGRATIONS.map(({ name, queries }) => ({
    name: name.replace(/\.sql$/, ''),
    sql: queries.join('--> statement-breakpoint'),
  }));
  expect(migrations.length).toBeGreaterThan(29);
  expect(migrationsThatBreak(migrations, 30, ALLOWED)).toEqual({});
});

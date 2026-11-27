/**
 * `node server.mjs setup-database`: prepares the database for a server that
 * runs as its own role (D63). Connected as the owner of the tables, it
 * applies the migrations and creates or updates the server's role with only
 * the rights to read and write rows, under the migrations' advisory lock,
 * then exits. The AWS ECS target runs it in a container that finishes before
 * the server's starts, on every start.
 *
 *   DATABASE_ADMIN_URL          the owner's connection string; its password may
 *                               come from PGPASSWORD instead
 *   EMBASSY_APP_ROLE            the server's role, for example embassy_app
 *   EMBASSY_APP_ROLE_PASSWORD   its password
 */
import { readFileSync } from 'node:fs';
import { prepareAppRole } from '@embassys/storage-postgres';
import { bundledMigrations } from './migrations.ts';

export const SETUP_SETTINGS =
  'Set DATABASE_ADMIN_URL, EMBASSY_APP_ROLE and EMBASSY_APP_ROLE_PASSWORD to prepare the database.';

export interface SetupDatabaseOptions {
  /** The Postgres migrations; by default the `drizzle` folder next to the running bundle. */
  migrationsFolder?: string | undefined;
}

/** Applies the migrations as the owner and prepares the server's role; throws naming what to set. */
export async function setupDatabase(
  env: Record<string, string | undefined>,
  { migrationsFolder = bundledMigrations() }: SetupDatabaseOptions = {},
): Promise<string> {
  const admin = env.DATABASE_ADMIN_URL?.trim();
  const role = env.EMBASSY_APP_ROLE?.trim();
  const password = env.EMBASSY_APP_ROLE_PASSWORD;
  if (!admin || !role || !password) throw new Error(SETUP_SETTINGS);
  await prepareAppRole(
    admin,
    migrationsFolder,
    { role, password },
    { readFile: (path) => readFileSync(path, 'utf8'), connectSeconds: 30 },
  );
  return `The database is migrated and ${role} may read and write its rows.`;
}

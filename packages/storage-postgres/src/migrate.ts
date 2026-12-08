import { drizzle } from 'drizzle-orm/postgres-js';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres, { type Sql } from 'postgres';
import type { OpenPostgresOptions } from './connect.ts';
import { appRoleStatements, checkRoleName, scramVerifier } from './roles.ts';
import { withRootCertificate } from './tls.ts';
import { connection } from './url.ts';

// Any fixed number; every Embassy server takes the same lock.
const MIGRATION_LOCK = 0x656d6273;

export type MigrateOptions = Pick<OpenPostgresOptions, 'password' | 'connectSeconds' | 'readFile'>;

function openOne(url: string, { password, connectSeconds = 10, readFile }: MigrateOptions): Sql {
  const tls = withRootCertificate(url, readFile);
  const { ssl } = tls;
  const { url: address, host } = connection(tls.url);
  return postgres(address, {
    ...(host ? { host } : {}),
    ...(password ? { password } : {}),
    ...(ssl ? { ssl } : {}),
    max: 1,
    connect_timeout: connectSeconds,
    onnotice: () => {},
  });
}

/** Runs `work` holding the advisory lock, so two servers starting together take turns. */
async function underLock(client: Sql, work: () => Promise<void>): Promise<void> {
  await client`select pg_advisory_lock(${MIGRATION_LOCK})`;
  try {
    await work();
  } finally {
    await client`select pg_advisory_unlock(${MIGRATION_LOCK})`;
  }
}

/** Whether the database has every migration in the folder, read without changing anything. */
async function upToDate(client: Sql, migrationsFolder: string): Promise<boolean> {
  const latest = Math.max(
    0,
    ...readMigrationFiles({ migrationsFolder }).map((migration) => migration.folderMillis),
  );
  try {
    const [row] = await client<{ at: string | null }[]>`
      select max(created_at)::text as at from drizzle.__drizzle_migrations`;
    return row?.at != null && Number(row.at) >= latest;
  } catch {
    // No migrations table yet, or no right to read it: the migrator decides.
    return false;
  }
}

/**
 * Applies the migrations in `migrationsFolder` over one connection, skipping
 * those already applied. It holds a Postgres advisory lock meanwhile, so two
 * copies of the server starting together migrate one after the other. When
 * every migration is already applied it only reads which ones are, so a
 * server whose role may not change the schema (D63) starts too.
 */
export async function migratePostgres(
  url: string,
  migrationsFolder: string,
  options: MigrateOptions = {},
): Promise<void> {
  const client = openOne(url, options);
  try {
    if (await upToDate(client, migrationsFolder)) return;
    await underLock(client, () => migrate(drizzle({ client }), { migrationsFolder }));
  } finally {
    await client.end({ timeout: 1 });
  }
}

const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Ensures the database named in `adminUrl` exists, creating it via the
 * `postgres` maintenance database when missing.
 */
export async function ensureDatabase(
  adminUrl: string,
  options: MigrateOptions = {},
): Promise<'created' | 'exists'> {
  const url = new URL(adminUrl);
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!DATABASE_NAME.test(name))
    throw new Error('DATABASE_ADMIN_URL must name a database such as embassys');
  url.pathname = '/postgres';
  const client = openOne(url.toString(), options);
  try {
    const found = await client`select 1 from pg_database where datname = ${name}`;
    if (found.length) return 'exists';
    await client.unsafe(`CREATE DATABASE "${name}"`);
    return 'created';
  } finally {
    await client.end({ timeout: 1 });
  }
}

/**
 * For hosts that run the server as its own role (D63): connected as the
 * owner of the tables, applies the migrations and then creates or updates
 * `role` with `password` and only the rights `Storage` needs
 * (`appRoleStatements`), all under the migrations' advisory lock. Safe to run
 * on every start.
 */
export async function prepareAppRole(
  url: string,
  migrationsFolder: string,
  { role, password }: { role: string; password: string },
  options: MigrateOptions = {},
): Promise<void> {
  checkRoleName(role);
  const verifier = await scramVerifier(password);
  const client = openOne(url, options);
  try {
    const [owner] = await client<{ user: string; database: string }[]>`
      select current_user as user, current_database() as database`;
    if (!owner) throw new Error('The database did not say who is connected');
    if (owner.user === role)
      throw new Error(`Connect as the owner of the tables to prepare ${role}, not as ${role}`);
    await underLock(client, async () => {
      await migrate(drizzle({ client }), { migrationsFolder });
      for (const statement of appRoleStatements({ role, verifier, database: owner.database }))
        await client.unsafe(statement);
    });
  } finally {
    await client.end({ timeout: 1 });
  }
}

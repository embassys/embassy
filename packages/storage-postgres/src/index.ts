import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import * as schema from './schema/index.ts';

export { schema };
export { openPostgres, type OpenPostgresOptions } from './connect.ts';
export { databaseUrls, NO_DATABASE, type DatabaseUrls } from './env.ts';
export { ensureDatabase, migratePostgres, prepareAppRole, type MigrateOptions } from './migrate.ts';
export {
  APPEND_ONLY_TABLES,
  appRoleStatements,
  checkRoleName,
  scramKeys,
  scramVerifier,
} from './roles.ts';
export { withRootCertificate, type ReadFile } from './tls.ts';
export { postgresStorage, type PostgresStorageOptions } from './storage.ts';

/**
 * Any Drizzle Postgres database with the tenant's schema. Adapters choose the
 * driver: postgres.js in production, PGlite in tests.
 */
export type PostgresDatabase = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Wraps a postgres.js client. Adapters own the client and its lifetime. */
export function createDatabase(client: Sql): PostgresDatabase {
  return drizzle({ client, schema });
}

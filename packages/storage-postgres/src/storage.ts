import type { Storage } from '@embassys/storage';
import {
  createSqlStorage,
  postgresDialect,
  sqlSchema,
  type SqlStorageOptions,
} from '@embassys/storage-sql';
import type { PostgresDatabase } from './index.ts';
import * as schema from './schema/index.ts';

export type PostgresStorageOptions = SqlStorageOptions;

/** `Storage` on Postgres. The caller owns the database client and its lifetime. */
export function postgresStorage(
  db: PostgresDatabase,
  options: PostgresStorageOptions = {},
): Storage {
  return createSqlStorage(db, tables, postgresDialect, options);
}

/** The schema as the shared tables, checked column for column when this compiles. */
const tables = sqlSchema(schema);

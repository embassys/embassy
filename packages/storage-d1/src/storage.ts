import type { Storage } from '@embassys/storage';
import {
  createSqlStorage,
  sqlSchema,
  sqliteDatabase,
  sqliteDialect,
  type SqlStorageOptions,
} from '@embassys/storage-sql';
import type { D1Database } from './index.ts';
import * as schema from './schema/index.ts';

export type D1StorageOptions = SqlStorageOptions;

/** The schema as the shared tables, checked column for column when this compiles. */
const tables = sqlSchema(schema);

/**
 * `Storage` on Cloudflare D1. D1 has no interactive transactions, and the
 * shared implementation needs none.
 */
export function d1Storage(db: D1Database, options: D1StorageOptions = {}): Storage {
  return createSqlStorage(sqliteDatabase(db), tables, sqliteDialect, options);
}

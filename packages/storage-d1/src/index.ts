import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import * as schema from './schema/index.ts';

export { schema };
export { d1Storage, type D1StorageOptions } from './storage.ts';

/** A Drizzle database over a D1 binding, with the tenant's schema. */
export type D1Database = DrizzleD1Database<typeof schema>;

/** Wraps the Worker's D1 binding. */
export function createDatabase(binding: Parameters<typeof drizzle>[0]): D1Database {
  return drizzle(binding, { schema });
}

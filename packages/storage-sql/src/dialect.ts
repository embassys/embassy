import { sql, type Column, type SQL } from 'drizzle-orm';
import { inBatch, inTransaction, type Together } from './atomic.ts';

/**
 * What differs between SQL databases in the shared implementation: lists of
 * IDs (JSON text in SQLite, `text[]` in Postgres), JSON objects (JSON text,
 * `jsonb`) and a few functions. IDs reach it parsed (`parseId`, D115), so
 * neither checks them. Everything else
 * is the same Drizzle calls on both.
 */
export interface SqlDialect {
  /** Better Auth's name for it, for its Drizzle adapter. */
  readonly authProvider: 'sqlite' | 'pg';
  /** True when the list holds `value`. */
  listHas(list: Column, value: string): SQL;
  /** The list without `value`. */
  listWithout(list: Column, value: string): SQL;
  /** The list with `value` added at its end. */
  listAppend(list: Column, value: string): SQL;
  /** How many items the list holds. */
  listLength(list: Column): SQL;
  /** The object with `key` set to `value`. */
  jsonSet(object: Column, key: string, value: unknown): SQL;
  /** True when the object's `key` is `true`. */
  jsonFlag(object: Column, key: string): SQL;
  /** The object without `key`. */
  jsonDrop(object: Column, key: string): SQL;
  /** The object, or null when it is empty. */
  jsonOrNull(object: SQL): SQL;
  /** The larger of two values. */
  greatest(a: Column, b: SQL): SQL;
  /** Runs writes as one (`Storage.atomic`): a batch on D1, a transaction on Postgres. */
  together: Together;
}

/** A JSON key the dialects write into SQL text; only the shared code's own names. */
function key(name: string): SQL {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`Not a key: ${name}`);
  return sql.raw(name);
}

/** SQLite (Cloudflare D1): lists and objects are JSON text. */
export const sqliteDialect: SqlDialect = {
  authProvider: 'sqlite',
  listHas: (list, value) => sql`exists (select 1 from json_each(${list}) where value = ${value})`,
  listWithout: (list, value) =>
    sql`(select json_group_array(value) from json_each(${list}) where value <> ${value})`,
  listAppend: (list, value) => sql`json_insert(${list}, '$[#]', ${value})`,
  listLength: (list) => sql`json_array_length(${list})`,
  jsonSet: (object, name, value) =>
    sql`json_set(${object}, '$.${key(name)}', json(${JSON.stringify(value)}))`,
  jsonFlag: (object, name) => sql`coalesce(json_extract(${object}, '$.${key(name)}'), 0) = 1`,
  jsonDrop: (object, name) => sql`json_remove(${object}, '$.${key(name)}')`,
  jsonOrNull: (object) => sql`nullif(${object}, '{}')`,
  greatest: (a, b) => sql`max(${a}, ${b})`,
  // D1 has no interactive transactions; a batch runs as one.
  together: inBatch,
};

/** Postgres: lists are `text[]` and objects `jsonb`. */
export const postgresDialect: SqlDialect = {
  authProvider: 'pg',
  listHas: (list, value) => sql`${value} = any(${list})`,
  listWithout: (list, value) => sql`array_remove(${list}, ${value})`,
  listAppend: (list, value) => sql`array_append(${list}, ${value})`,
  listLength: (list) => sql`cardinality(${list})`,
  jsonSet: (object, name, value) => sql`${object} || ${JSON.stringify({ [name]: value })}::jsonb`,
  jsonFlag: (object, name) => sql`coalesce(${object} ->> '${key(name)}', 'false') = 'true'`,
  jsonDrop: (object, name) => sql`${object} - '${key(name)}'`,
  jsonOrNull: (object) => sql`nullif(${object}, '{}'::jsonb)`,
  greatest: (a, b) => sql`greatest(${a}, ${b})`,
  together: inTransaction,
};

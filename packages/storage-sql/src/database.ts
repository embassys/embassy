/**
 * The database and schema the shared implementation is written against
 * (D128). Drizzle's SQLite and Postgres builders take the same calls
 * (`select`, `insert … onConflictDoUpdate`, `update … returning`) but share
 * no type, so the shared code is typed with Postgres's builder over the
 * tables in `./tables.ts`, and every query is checked against them. Each
 * backend enters through `sqlSchema`, which checks its schema against those
 * tables column for column; D1's database also passes through
 * `sqliteDatabase`, the one place a SQLite database is seen as the shared
 * type, which holds because both builders write the same SQL for the calls
 * the shared code makes. Each backend's run of `storageContract` checks that.
 */
import type { Column, InferInsertModel, InferSelectModel, SQL, Table } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import type * as tables from './tables.ts';

/** The tables the shared implementation reads and writes. */
export type SqlSchema = typeof tables;

/**
 * A Drizzle database as the shared implementation sees it: Postgres's
 * builder, over any schema (which only Drizzle's relational queries read,
 * and the shared code makes none).
 */
export type SqlDatabase = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/** A Drizzle database on SQLite that runs statements in one batch (D1, libSQL). */
export type SqliteDatabase = BaseSQLiteDatabase<'async', unknown, Record<string, unknown>> & {
  batch<U extends BatchItem<'sqlite'>, T extends Readonly<[U, ...U[]]>>(
    batch: T,
  ): Promise<BatchResponse<T>>;
};

/** What `inBatch` runs on a SQLite database: statements the shared code built, as one batch. */
export interface SqliteBatch {
  run(query: SQL): PromiseLike<unknown>;
  batch(statements: readonly [PromiseLike<unknown>, ...PromiseLike<unknown>[]]): Promise<unknown[]>;
}

/**
 * A SQLite database seen as the shared type. Its builder takes the calls the
 * shared code makes and writes the same SQL for them as Postgres's, with the
 * dialect's own functions (`./dialect.ts`); D1's run of `storageContract`
 * checks that.
 */
export function sqliteDatabase(db: SqliteDatabase): SqlDatabase {
  return db as unknown as SqlDatabase;
}

/** The SQLite database `sqliteDatabase` was given, for its batch. */
export function asSqlite(db: SqlDatabase): SqliteBatch {
  return db as unknown as SqliteBatch;
}

/**
 * A backend's Drizzle schema seen as the shared tables. It compiles only when
 * every shared table is in the schema under the same SQL name with the same
 * columns, no more and no fewer, each with the same SQL name and
 * nullability, a type the shared one narrows (`Id<'user'>` for text, a union
 * of statuses for text, `string[]` for JSON text), and none that the backend
 * needs on insert left optional here. Otherwise the error names each
 * difference, such as `"connections.ownerId: name is owner"`.
 */
export function sqlSchema<S extends object>(schema: S & SchemaCheck<S>): SqlSchema {
  return schema as unknown as SqlSchema;
}

type SchemaCheck<S> = [SchemaMismatch<S>] extends [never]
  ? unknown
  : { 'differs from the shared tables': `${SchemaMismatch<S>}` };

/** Each way `S` differs from the shared tables, as `"table.column: what"`; never when none. */
export type SchemaMismatch<S> = {
  [N in keyof SqlSchema]: N extends keyof S
    ? TableMismatch<N, S[N], SqlSchema[N]>
    : `${N}: missing`;
}[keyof SqlSchema];

type TableMismatch<N extends string, B, S extends Table> = B extends Table
  ?
      | (Named<B['_']['name'], S['_']['name']> extends infer M extends string
          ? `${N}: ${M}`
          : never)
      | {
          [K in keyof S['_']['columns'] & string]: K extends keyof B['_']['columns']
            ? ColumnMismatch<
                B['_']['columns'][K],
                S['_']['columns'][K],
                InferSelectModel<B>[K & keyof InferSelectModel<B>],
                InferSelectModel<S>[K & keyof InferSelectModel<S>],
                K extends RequiredKeys<InferInsertModel<B>>
                  ? K extends RequiredKeys<InferInsertModel<S>>
                    ? false
                    : true
                  : false
              > extends infer M extends string
              ? `${N}.${K}: ${M}`
              : never
            : `${N}.${K}: missing`;
        }[keyof S['_']['columns'] & string]
      | {
          [
            K in Exclude<keyof B['_']['columns'], keyof S['_']['columns']> & string
          ]: `${N}.${K}: not in the shared tables`;
        }[Exclude<keyof B['_']['columns'], keyof S['_']['columns']> & string]
  : `${N}: not a table`;

type ColumnMismatch<B, S, BRead, SRead, Needed extends boolean> = B extends Column
  ? S extends Column
    ?
        | Named<B['_']['name'], S['_']['name']>
        | (Same<B['_']['notNull'], S['_']['notNull']> extends true
            ? never
            : B['_']['notNull'] extends true
              ? 'not null there'
              : 'nullable there')
        // The type here may narrow the backend's: an ID's kind, a status's values, a JSON column's shape.
        | ([NonNullable<SRead>] extends [NonNullable<BRead>] ? never : 'type differs')
        | (Needed extends true ? 'required on insert there' : never)
    : 'not a column'
  : 'not a column';

/** How a name differs; a name that is only `string` cannot be checked. */
type Named<B extends string, S extends string> = string extends B | S
  ? 'name not written out'
  : B extends S
    ? never
    : `name is ${B}`;

type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];

type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

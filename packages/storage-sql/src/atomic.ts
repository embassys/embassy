/**
 * `Storage.atomic` on SQL databases: writes are built as statements first
 * (`SqlWrite`), then run as one, in a transaction on Postgres or one
 * `batch()` on D1, which has no interactive transactions. A write whose null
 * answer must undo the others (a guard) is checked in SQL on D1: right after
 * its statement, a check that fails the batch when that statement changed no
 * row (`changes()`), so everything before it rolls back too.
 */
import type { AtomicWriteName, Write } from '@embassys/storage';
import { sql } from 'drizzle-orm';
import { asSqlite, type SqlDatabase } from './database.ts';

/** A statement built by Drizzle, run when awaited or by `batch()`. */
type Statement = PromiseLike<unknown>;

/** A write as the SQL storage builds it. */
export interface SqlWrite<T> extends Write<T> {
  /** Its statements on `d` (the database or a transaction); null when it answers without asking. */
  statements(d: SqlDatabase): Statement[] | null;
  /** Its answer, from what its statements returned, in order. */
  read(results: unknown[]): T;
  /** Whether it answers null when its last statement changes no row, which undoes the writes run with it. */
  readonly guard: boolean;
}

/** A store's `atomic` writes, as the SQL storage builds them. */
export type SqlWrites<S> = {
  readonly [K in keyof S]: S[K] extends (...args: infer A) => Write<infer R>
    ? (...args: A) => SqlWrite<R>
    : never;
};

const writes = new WeakSet<object>();

/** Builds a write; only writes built here run (`isSqlWrite`). */
export function sqlWrite<T>(
  name: AtomicWriteName,
  args: readonly unknown[],
  definition: Pick<SqlWrite<T>, 'statements' | 'read'> & { guard?: boolean },
): SqlWrite<T> {
  const built: SqlWrite<T> = {
    name,
    args,
    statements: definition.statements,
    read: definition.read,
    guard: definition.guard ?? false,
  };
  writes.add(built);
  return built;
}

export function isSqlWrite(value: unknown): value is SqlWrite<unknown> {
  return typeof value === 'object' && value !== null && writes.has(value);
}

/** How a dialect runs writes as one: their answers in order, or null when a guard changed nothing. */
export type Together = (db: SqlDatabase, run: SqlWrite<unknown>[]) => Promise<unknown[] | null>;

/** Thrown inside a transaction to undo it when a guard changed nothing. */
class Unchanged extends Error {}

/** Postgres: one transaction, each write's statements in turn. */
export const inTransaction: Together = async (db, run) => {
  try {
    return await db.transaction(async (tx) => {
      const answers: unknown[] = [];
      for (const write of run) {
        const statements = write.statements(tx);
        if (!statements && write.guard) throw new Unchanged();
        const results: unknown[] = [];
        for (const statement of statements ?? []) results.push(await statement);
        const answer = write.read(results);
        if (write.guard && answer === null) throw new Unchanged();
        answers.push(answer);
      }
      return answers;
    });
  } catch (error) {
    if (error instanceof Unchanged) return null;
    throw error;
  }
};

/**
 * Fails the statement it is in when the statement before it in the batch
 * changed no row: SQLite has no `raise()` outside a trigger, so this
 * overflows an integer, which D1 reports as `integer overflow`.
 */
const UNCHANGED_CHECK = sql`select case when changes() = 0 then abs(-9223372036854775807 - 1 - changes()) else 0 end`;
const isUnchanged = (error: unknown) => /integer overflow/i.test(String(error));

/** SQLite (D1): one batch, with a check after each guard. */
export const inBatch: Together = async (db, run) => {
  const lite = asSqlite(db);
  const statements: Statement[] = [];
  const spans: [number, number][] = [];
  for (const write of run) {
    const own = write.statements(db) ?? [];
    if (own.length === 0 && write.guard) return null;
    spans.push([statements.length, own.length]);
    statements.push(...own);
    if (write.guard) statements.push(lite.run(UNCHANGED_CHECK));
  }
  const [first, ...rest] = statements;
  if (!first) return run.map((write) => write.read([]));
  let results: unknown[];
  try {
    results = rest.length === 0 ? [await first] : await lite.batch([first, ...rest]);
  } catch (error) {
    if (isUnchanged(error)) return null;
    throw error;
  }
  return run.map((write, i) => {
    const [start, length] = spans[i]!;
    return write.read(results.slice(start, start + length));
  });
};

/** Runs one write on its own: its statements together when it has several, so all or none stand. */
export async function runWrite<T>(
  db: SqlDatabase,
  together: Together,
  write: SqlWrite<T>,
): Promise<T> {
  const statements = write.statements(db);
  if (!statements) return write.read([]);
  if (statements.length > 1) {
    const [answer] = (await together(db, [{ ...write, guard: false }])) ?? [null];
    return answer as T;
  }
  return write.read(statements.length ? [await statements[0]] : []);
}

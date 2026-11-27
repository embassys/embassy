import { and, eq, inArray, isNull, lte, min, sql, type SQL } from 'drizzle-orm';
import type { SqlDatabase, SqlSchema } from './database.ts';

/**
 * A table of jobs that workers take with a lease: each row is due at
 * `next_attempt_at`; claiming counts the try and pushes that time to the
 * lease's end, so another worker takes it over only once the lease ran out;
 * a row ends once `finished_at` is set. Sends to phones and events to
 * assistants' webhooks are both kept so.
 */
export interface LeaseQueue<Row, New> {
  /** Queues rows, each due at `at`, untried. */
  add(rows: New[], at: Date): Promise<Row[]>;
  /**
   * Takes up to `limit` rows due at `at` (and matching `where`), oldest due
   * first: counts the try and holds each until `leaseUntil`, in one statement.
   */
  claim(at: Date, leaseUntil: Date, limit: number, where?: SQL): Promise<Row[]>;
  /** Ends the unfinished rows matching `where` at `at`, also setting `set`. */
  finish(where: SQL, at: Date, set?: Partial<Row>): Promise<void>;
  /** The same, built on `d` (the database or a transaction) and not yet run, for a write run with others. */
  finishing(d: SqlDatabase, where: SQL, at: Date, set?: Partial<Row>): PromiseLike<unknown>;
  /** Makes an unfinished row due again at `at`, also setting `set`. */
  retry(id: Row extends { id: infer I } ? I : never, at: Date, set?: Partial<Row>): Promise<void>;
  /** When the next unfinished row is due; null when none waits. */
  nextDue(): Promise<Date | null>;
}

/** The tables kept as lease queues: each has the lease columns, the same in each (`tests/types.test.ts`). */
export type LeaseTable = SqlSchema['pushDeliveries'] | SqlSchema['mcpDeliveries'];

/** What a queued row is given; the queue sets the lease columns. */
type New<T extends LeaseTable> = Omit<
  T['$inferInsert'],
  'attempts' | 'nextAttemptAt' | 'createdAt'
>;

/** A queue over `table`, the statements on `db`. */
export function leaseQueue<T extends LeaseTable>(
  db: SqlDatabase,
  table: T,
): LeaseQueue<T['$inferSelect'], New<T>> {
  // Drizzle types no statement on a table chosen by a type parameter, so
  // they are typed against one queue's table and the others are seen as it:
  // the lease columns are the same in each, and the rest only pass through.
  return queueOn(db, table as unknown as Lease) as unknown as LeaseQueue<T['$inferSelect'], New<T>>;
}

/** The table the statements are typed against. */
type Lease = SqlSchema['pushDeliveries'];

function queueOn(db: SqlDatabase, table: Lease): LeaseQueue<Lease['$inferSelect'], New<Lease>> {
  const unfinished = isNull(table.finishedAt);
  const finishing = (
    d: SqlDatabase,
    where: SQL,
    at: Date,
    set: Partial<Lease['$inferSelect']> = {},
  ): PromiseLike<unknown> =>
    d
      .update(table)
      .set({ finishedAt: at, ...set })
      .where(and(where, unfinished));
  return {
    async add(rows, at) {
      if (!rows.length) return [];
      return db
        .insert(table)
        .values(rows.map((row) => ({ ...row, attempts: 0, nextAttemptAt: at, createdAt: at })))
        .returning();
    },
    async claim(at, leaseUntil, limit, where) {
      const due = and(unfinished, lte(table.nextAttemptAt, at), where);
      return db
        .update(table)
        .set({ attempts: sql`${table.attempts} + 1`, nextAttemptAt: leaseUntil })
        .where(
          and(
            due,
            inArray(
              table.id,
              db
                .select({ id: table.id })
                .from(table)
                .where(due)
                .orderBy(table.nextAttemptAt)
                .limit(limit),
            ),
          ),
        )
        .returning();
    },
    async finish(where, at, set = {}) {
      await finishing(db, where, at, set);
    },
    finishing,
    async retry(id, at, set = {}) {
      await db
        .update(table)
        .set({ nextAttemptAt: at, ...set })
        .where(and(eq(table.id, id), unfinished));
    },
    async nextDue() {
      const [row] = await db
        .select({ at: min(table.nextAttemptAt) })
        .from(table)
        .where(unfinished);
      return row?.at ?? null;
    },
  };
}

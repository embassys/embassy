/**
 * Writes that stand together or not at all (`Storage.atomic`): a change and
 * the audit event that records it, or a change made of several statements.
 * D1 has no interactive transactions, only a batch of statements run as one,
 * so the writes are built first and run once they are all known: Postgres
 * runs them in one transaction, D1 in one `batch()`.
 */
import type { AuditStore } from './audit.ts';
import type { ActionStore } from './executions.ts';
import type { PermissionStore } from './permissions.ts';

declare const result: unique symbol;

/** The operations that can run together, as `store.operation`. */
export type AtomicWriteName =
  | `permissions.${AtomicPermissionWrite}`
  | 'actions.settle'
  | 'audit.record';

type AtomicPermissionWrite =
  | 'approve'
  | 'deny'
  | 'withdraw'
  | 'revoke'
  | 'endSooner'
  | 'checkEach'
  | 'shareFewer'
  | 'setConnections'
  | 'dropConnection';

/** One write, built and not yet run; only the storage that built it runs it. */
export interface Write<T> {
  /** The operation, such as `permissions.approve`. */
  readonly name: AtomicWriteName;
  /** What it was built with, as the operation takes it, for code that hears of each change. */
  readonly args: readonly unknown[];
  /** What it answers once run (a type only). */
  readonly [result]?: T;
}

/** An operation of a store, built instead of run. */
type Built<F> = F extends (...args: infer A) => Promise<infer R> ? (...args: A) => Write<R> : never;

/** The writes `atomic` can run, each as the store operation of the same name. */
export interface AtomicWrites {
  readonly permissions: { readonly [K in AtomicPermissionWrite]: Built<PermissionStore[K]> };
  readonly actions: { readonly settle: Built<ActionStore['settle']> };
  readonly audit: { readonly record: Built<AuditStore['record']> };
}

/** What `atomic` answers for its writes: each one's result, which is never null. */
export type AtomicResults<W extends readonly Write<unknown>[]> = {
  -readonly [K in keyof W]: W[K] extends Write<infer T> ? Exclude<T, null> : never;
};

export interface Atomic {
  /**
   * Runs writes so that all stand or none does. `build` names them on `tx`,
   * in order; they run once it returns. A write whose operation answers null
   * (it changed nothing: not a waiting request of this owner's, not a live
   * permission) undoes the writes before it and skips the rest, and `atomic`
   * answers null; otherwise it answers each write's result, in order. A write
   * that fails undoes them all, and its error is thrown.
   */
  atomic<const W extends readonly Write<unknown>[]>(
    build: (tx: AtomicWrites) => W,
  ): Promise<AtomicResults<W> | null>;
}

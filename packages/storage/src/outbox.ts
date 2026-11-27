/**
 * Events the storage could not record when they happened (D245): the access
 * log's row of a call, or an audit event, kept here to be recorded by the
 * job, so a failure of the access log or the audit trail delays a record
 * rather than losing it. Policy metadata only, as the rows themselves.
 */
import type { AccessLogEntry } from './access-log.ts';
import type { NewAuditEvent } from './audit.ts';

/** One record that waits: its row as it would have been written, with when it happened. */
export type OutboxRow =
  | { kind: 'access'; entry: AccessLogEntry & { at: Date } }
  | { kind: 'audit'; event: NewAuditEvent & { at: Date } };

export interface OutboxEntry {
  id: string;
  row: OutboxRow;
  /** How many times recording it failed since it was kept. */
  attempts: number;
  createdAt: Date;
}

export interface EventOutboxStore {
  /** Keeps a record to write later. */
  add(row: OutboxRow, at: Date): Promise<void>;
  /** The records due by `at`, oldest first, at most `limit`. */
  due(at: Date, limit: number): Promise<OutboxEntry[]>;
  /** A record that was written: it goes. */
  remove(id: string): Promise<void>;
  /** A record that could not be written again: tried next at `until`. */
  defer(id: string, until: Date): Promise<void>;
  /** How many records wait, for the job's report. */
  count(): Promise<number>;
}

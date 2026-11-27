/** The audit trail. */

/** Who made a change in the audit trail. */
export type AuditActorType = 'user' | 'system' | 'admin';

/**
 * One state change that is not a read, a row of `audit_events`. `before` and `after` hold policy metadata
 * only, never provider content.
 */
export interface NewAuditEvent {
  actorType: AuditActorType;
  /** The user who made it; null for the server. */
  actorId: string | null;
  /** A dotted name, such as `permission.narrowed` or `execution.approved`. */
  action: string;
  subjectType: string;
  subjectId: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  traceId?: string | null;
  /** A hash of the client's address; null, as Embassy keeps none where events are written. */
  ipHash?: string | null;
  /** When it happened; now when left out. */
  at?: Date;
}

export interface AuditEvent {
  /** Increases with each event. */
  id: number;
  occurredAt: Date;
  actorType: AuditActorType;
  actorId: string | null;
  action: string;
  subjectType: string;
  subjectId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  traceId: string | null;
  ipHash: string | null;
}

/** Which events `AuditStore.list` returns. Every filter given must hold. */
export interface AuditFilter {
  subjectType?: string;
  subjectId?: string;
  actorId?: string;
  action?: string;
  limit: number;
}

/**
 * The audit trail. Append-only: nothing changes or deletes
 * an event, the database refuses both, and an event outlives the people and
 * rows it names, which it holds by ID only.
 */
export interface AuditStore {
  /** Appends one event. */
  record(event: NewAuditEvent): Promise<void>;
  /** The events matching `filter`, newest first. */
  list(filter: AuditFilter): Promise<AuditEvent[]>;
}

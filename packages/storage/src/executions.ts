/** Reads and writes under a permission, kept in one table, `template_executions`. */
import type { AccessLogEntry } from './access-log.ts';
import type { Id } from './ids.ts';
import type { AutoDecision } from './permissions.ts';

/**
 * Reads and writes are kept in one table, `template_executions`: `effect`
 * tells them apart and `status` is the client API's execution status.
 * `executions` and `actions` below are two views of it, for reads and for
 * writes held for confirmation.
 */
export type ExecutionEffect = 'read' | 'mutation';

/** The client API's execution statuses. Only a write is ever `unknown` (D244). */
export type ExecutionStatus =
  | 'pending_review'
  | 'running'
  | 'succeeded'
  | 'rejected'
  | 'expired'
  | 'failed'
  | 'unknown';

/**
 * One write under a permission (a message, an event), held until the owner
 * confirms it. The first write of a request is held with the request and
 * runs when the owner approves it. A row of `template_executions` with `effect` `mutation`.
 */
export type ActionStatus =
  | 'pending_review'
  | 'running'
  | 'succeeded'
  /** The owner refused it, or declined the request it came with. */
  | 'rejected'
  | 'failed'
  /** Nobody confirmed it in time, or its permission ended first. */
  | 'expired'
  /**
   * It went to the provider, and whether the provider acted is not known:
   * its answer never came, or the process ended before the outcome was kept
   * (D244). It is never run again on its own, and the same write asked
   * again is this one; the server's job asks the provider where it can.
   */
  | 'unknown';

/**
 * How long a write may stay `running` before the job takes its process to
 * have ended and marks it `unknown` (D244): well past one provider call's
 * limits, so a slow write still running is never taken for a lost one.
 */
export const RUNNING_LAPSE_MS = 10 * 60_000;

/** How long an `unknown` write keeps its sealed input, for the job to ask its provider (D244). */
export const UNKNOWN_KEEP_MS = 7 * 24 * 3_600_000;

export interface Action {
  id: Id<'action'>;
  permissionId: Id<'permission'>;
  ownerId: Id<'user'>;
  holderId: Id<'user'>;
  capability: string;
  /** From the write's content, so asking for the same write again is the same write. */
  key: string;
  /**
   * A `pending_review` row whose `reviewExpiresAt` has passed is a lapsed
   * hold: readers treat it as `expired`, and the next `hold` stores that.
   */
  status: ActionStatus;
  /** What the write returned (the capability's output), once it succeeded. */
  receipt: Record<string, unknown> | null;
  /** Why it failed, or why its outcome is not known: an error reason. */
  error: string | null;
  /** The OAuth client ID of the assistant that asked and can resume this write. */
  requestedBy: string | null;
  /**
   * The holder confirms it first (they set this assistant to Ask me); the
   * owner confirms it after, as every write.
   */
  holderCheck: boolean;
  createdAt: Date;
  reviewExpiresAt: Date;
  decidedAt: Date | null;
  /**
   * When a caller claimed the write for dispatch. While a protected write
   * is approved and waiting for its assistant it is `running` with no dispatch.
   * Its ID is the write's operation ID, the same on every attempt, which the
   * provider gets as its idempotency key where it takes one (D244).
   */
  dispatchedAt: Date | null;
  /** What Auto decided for it (D264): approved, or held with why; none when it was not set to Auto. */
  auto?: AutoDecision | null;
  /**
   * Why the assistant said it made this write, in its own words; none when
   * it gave no reason. A permission's purpose is its first request's, so a
   * later write under it shows its own here.
   */
  purpose?: string | null;
}

export interface NewAction {
  permissionId: Id<'permission'>;
  ownerId: Id<'user'>;
  holderId: Id<'user'>;
  capability: string;
  key: string;
  sealed: string;
  requestedBy: string | null;
  reviewExpiresAt: Date;
  /** The holder confirms it first; false when left out. */
  holderCheck?: boolean;
  /** What Auto decided for it (D264); none when left out. */
  auto?: AutoDecision | null;
  /** Why the assistant said it made this write; none when left out. */
  purpose?: string | null;
}

export interface ActionStore {
  /**
   * The same write (`key`) under the permission while it waits, runs, has
   * run or has an unknown outcome; otherwise a new held one. Lapsed holds are
   * expired first.
   */
  hold(input: NewAction, now: Date): Promise<{ action: Action; created: boolean }>;
  /** One write, or only when `party` is its owner or holder. */
  get(id: Id<'action'>, party?: Id<'user'>): Promise<Action | null>;
  /**
   * The write's input and account, sealed by the vault, while it is kept: until
   * it ran, was refused or lapsed (D117). Never on `Action`, so a listing does
   * not carry it.
   */
  input(id: Id<'action'>): Promise<string | null>;
  /** The newest write under the permission with this key, in any state. */
  latest(permissionId: Id<'permission'>, key: string): Promise<Action | null>;
  /** The writes under a permission, or an owner's or holder's writes in one state; oldest first. */
  list(
    query:
      | { permissionId: Id<'permission'> }
      | { ownerId: Id<'user'>; status: ActionStatus }
      | { holderId: Id<'user'>; status: ActionStatus },
  ): Promise<Action[]>;
  /**
   * The owner confirms: a held, unlapsed write the holder no longer checks
   * becomes `running`, optionally replacing its sealed input (e.g. with the
   * account or calendar chosen on confirming). With 'defer', approve it but
   * leave dispatch to its assistant before the same deadline.
   */
  start(
    id: Id<'action'>,
    ownerId: Id<'user'>,
    now: Date,
    sealed?: string,
    dispatch?: 'defer',
  ): Promise<Action | null>;
  /** The requesting assistant claims an approved, unexpired write exactly once. */
  claim(
    id: Id<'action'>,
    holderId: Id<'user'>,
    clientId: string,
    now: Date,
  ): Promise<Action | null>;
  /**
   * The holder confirms a held, unlapsed write they check first; it then
   * waits for the owner. Null when it is not one.
   */
  pass(id: Id<'action'>, holderId: Id<'user'>, now: Date): Promise<Action | null>;
  /**
   * A running write ends; its sealed input is dropped, except for `unknown`,
   * which keeps it for the job to ask the provider (D244). Null when it was
   * not running.
   */
  finish(
    id: Id<'action'>,
    outcome:
      | { status: 'succeeded'; receipt: Record<string, unknown> }
      | { status: 'failed'; error: string }
      | { status: 'unknown'; error: string },
  ): Promise<Action | null>;
  /**
   * Writes still `running` that were sent at or before `before` become
   * `unknown` (`error` `interrupted`), keeping their inputs: the process
   * that ran them ended (D244). At most `limit`, oldest first.
   */
  lapse(before: Date, limit: number): Promise<Action[]>;
  /** `unknown` writes that still keep their inputs, oldest first, at most `limit`. */
  unresolved(limit: number): Promise<Action[]>;
  /**
   * An `unknown` write's outcome is found: the provider has it (`succeeded`)
   * or says it never had it (`failed`); its sealed input is dropped. Null when
   * it was not `unknown`.
   */
  resolve(
    id: Id<'action'>,
    outcome:
      | { status: 'succeeded'; receipt: Record<string, unknown> }
      | { status: 'failed'; error: string },
  ): Promise<Action | null>;
  /**
   * Whoever confirms it now refuses a held write (the holder while they check
   * it, the owner after); its sealed input is dropped. Null when it is not one.
   */
  reject(id: Id<'action'>, userId: Id<'user'>, now: Date): Promise<Action | null>;
  /**
   * Ends every held write under a permission, or only those of `ids`, as
   * `rejected` (the owner declined the request) or `expired` (it was withdrawn
   * or ended, or no longer covers its account), dropping their inputs.
   */
  settle(
    permissionId: Id<'permission'>,
    status: 'rejected' | 'expired',
    now: Date,
    ids?: Id<'action'>[],
  ): Promise<void>;
}

/**
 * One account's part of a kept read: its records by provider ID, never their
 * content (D29). A later read by ID that does not match `digest` is refused.
 */
export interface KeptPart {
  connectionId: Id<'connection'>;
  /** The records' provider IDs, in the order the account returned them. */
  ids: string[];
  /** Of those, the ones whose full content the read returned (an email's body). */
  full: string[];
  /** Per record, a digest of what opening it must still match; null when it cannot open. */
  details: (string | null)[];
  /** The account's own next-page cursor. */
  cursor: string | null;
  /** A digest of what the account returned. */
  digest: string;
}

/** What a read keeps for 10 minutes: IDs and digests only, never content. */
export interface Kept {
  /** The inputs the read ran with. */
  input: Record<string, unknown>;
  parts: KeptPart[];
  /** Accounts a merged read left out, and why. */
  skipped: { connectionId: Id<'connection'>; reason: string }[];
  /** The released records in order, as [part, index in that part]. */
  order: [number, number][];
  /**
   * For a read held for someone to check: each account's access-log row as
   * it ran, written once the read is approved and never while it waits or
   * after a refusal (D255). Absent for a read released at once.
   */
  uses?: HeldUse[];
}

/** One access-log row a held read writes when it is approved; its time is the approval's. */
export type HeldUse = Omit<AccessLogEntry, 'outcome' | 'at'>;

/**
 * A read that ran, or one record opened from one (`get_record_details`): a
 * row of `template_executions` with `effect` `read`.
 * Only the holder's same assistant can follow or open it.
 */
export interface Execution {
  id: Id<'execution'>;
  ownerId: Id<'user'>;
  holderId: Id<'user'>;
  /** The OAuth client ID of the assistant that read it. */
  clientId: string;
  /** The permission it ran under; null for a read of the holder's own accounts. */
  permissionId: Id<'permission'> | null;
  capability: string;
  /** From the read's inputs and account, so following a request finds the read it asked for. */
  fingerprint: string;
  /** For a record opened from another read: that read, and the record's index in it. */
  parentId: Id<'execution'> | null;
  recordIndex: number | null;
  /** Null once it expired. */
  kept: Kept | null;
  /**
   * For a read checked before the holder's assistant gets it: by the holder
   * (Ask me) or the owner (`before_release`). `pending` until
   * decided, then `approved` or `rejected`, or `expired` if its permission came to
   * share less first (an account dropped, or its terms narrowed).
   * Null for a read released at once.
   */
  review: ExecutionReview | null;
  /** Who decides it while it is `pending`; the owner for a read released at once. */
  reviewerId: Id<'user'>;
  /** The holder checks it first and the owner after. */
  thenOwner: boolean;
  /**
   * For an attachment of the record held for someone to check before its
   * link is made: which of the record's
   * attachments, and a SHA-256 of its bytes. Null for a read or a record.
   */
  attachment: HeldAttachment | null;
  createdAt: Date;
  expiresAt: Date;
  /**
   * What Auto decided for it (D264): approved, so its records open as it
   * did, or held for the holder with why; none when it was not set to Auto.
   */
  auto?: AutoDecision | null;
  /**
   * Why the assistant said it made this read, in its own words, for whoever
   * checks it or a record or attachment held from it; none when it gave no reason.
   */
  purpose?: string | null;
}

/** `expired`: it can never be released, since its permission came to share less while it waited. */
export type ExecutionReview = 'pending' | 'approved' | 'rejected' | 'expired';

export interface HeldAttachment {
  index: number;
  sha256: string;
}

export type NewExecution = Omit<
  Execution,
  'id' | 'createdAt' | 'review' | 'reviewerId' | 'thenOwner' | 'attachment'
> & {
  /** An attachment of the record `recordIndex` of `parentId`, held for someone to check. */
  attachment?: HeldAttachment;
  /** `pending` to hold it for someone to check. */
  review?: 'pending' | null;
  /** Who checks a held read; the holder when left out. */
  reviewerId?: Id<'user'>;
  /** The holder checks it first, then the owner; false when left out. */
  thenOwner?: boolean;
};

export interface ExecutionStore {
  /**
   * Stores a read, first deleting expired ones with the same permission,
   * holder, assistant and fingerprint. A record already opened from the same
   * read, or the same attachment held, is returned instead (`created` false).
   */
  create(input: NewExecution, at: Date): Promise<{ execution: Execution; created: boolean }>;
  /** One read, or only when `party` is its owner, holder or whoever checks it. */
  get(id: Id<'execution'>, party?: Id<'user'>): Promise<Execution | null>;
  /** The newest read (not an opened record) under a permission by this holder and assistant. */
  latest(query: {
    permissionId: Id<'permission'>;
    holderId: Id<'user'>;
    clientId: string;
    capability: string;
    fingerprint: string;
  }): Promise<Execution | null>;
  /** The record opened from a read at this index, if it was. */
  opened(parentId: Id<'execution'>, recordIndex: number): Promise<Execution | null>;
  /** The attachment of that record held for someone to check, if it was. */
  heldAttachment(
    parentId: Id<'execution'>,
    recordIndex: number,
    attachmentIndex: number,
  ): Promise<Execution | null>;
  /**
   * The holder's reads (not opened records) by this assistant of one owner's
   * data with one capability that are still kept at `at` and were released
   * (not held for the holder, or approved), newest first, at most `limit`:
   * where a record named by its ID opens from.
   */
  recent(query: {
    ownerId: Id<'user'>;
    holderId: Id<'user'>;
    clientId: string;
    capability: string;
    at: Date;
    limit: number;
  }): Promise<Execution[]>;
  /**
   * Whoever checks a held read now decides it, while it is kept. A holder's
   * yes on a read the owner checks after (`thenOwner`) passes it to the
   * owner, still `pending`. Null when it is not one.
   */
  decide(
    id: Id<'execution'>,
    reviewerId: Id<'user'>,
    approve: boolean,
    at: Date,
  ): Promise<Execution | null>;
  /** The reads held for this person to check that are still kept at `at`, oldest first. */
  held(reviewerId: Id<'user'>, at: Date): Promise<Execution[]>;
  /**
   * The reads held for a check under a permission that read any of these
   * accounts (every held read when null) expire, dropping what they kept, so
   * they can never be released once a permission shares less.
   */
  expireHeld(
    permissionId: Id<'permission'>,
    connectionIds: Id<'connection'>[] | null,
    at: Date,
  ): Promise<void>;
}

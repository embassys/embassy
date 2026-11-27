/**
 * What happened to people's data, as one stream of typed events
 * (`AccessEvent`): every capability run (the access log's rows) and every
 * change of state that is not a read (the audit trail), with policy metadata
 * only, never provider content.
 *
 * Sinks hear them. The storage is the default sink and writes the rows the
 * access log and the audit trail always had (`accessLogRow`, `auditRow`); a
 * deployment adds sinks of its own (`security.audit.sinks` in `createEmbassy`), and the server
 * hears decisions about permissions here (D108). A change to a permission and
 * its audit event are written together (`change`, `Storage.atomic`).
 *
 * A storage row that cannot be written is kept in the outbox, when there is
 * one, for the job to write later (D245), and `audit.not_recorded` is logged
 * either way. Only when it cannot be kept either is it lost; then the call or
 * change stands, as before, unless the deployment refuses what the storage
 * cannot record (`failClosed`): then a call whose row cannot be written is
 * refused with `audit_unavailable`, and a change whose event cannot be
 * written is not made.
 */
import type {
  AccessLogEntry,
  AccessLogStore,
  Action,
  Atomic,
  AtomicResults,
  AtomicWrites,
  AuditStore,
  EventOutboxStore,
  Execution,
  OutboxRow,
  NewAuditEvent,
  Permission,
  Write,
  Id,
} from '@embassys/storage';
import { AccessError } from './errors.ts';

/** The `execution.<action>` names the audit trail records for reads and writes. */
export type ExecutionAuditAction =
  | 'created'
  | 'held'
  | 'dispatched'
  | 'succeeded'
  | 'failed'
  /** A write whose outcome at its provider is not known (D244). */
  | 'unknown'
  | 'confirmed'
  | 'approved'
  | 'rejected'
  | 'attachment_downloaded'
  | 'attachment_previewed';

/** One capability run, as the access log keeps it, without its outcome (the event's type says it). */
export type CallFacts = Omit<AccessLogEntry, 'outcome'>;

/** A read or write, as its audit event names it. */
export interface ExecutionFacts {
  id: string;
  /** The execution status after the change (`readStatus` for a read). */
  status: string;
  /** The catalog template it ran (`contracts/catalog/templates.json`), such as `calendar.read@1`, when known. */
  template: string | null;
  ownerId: Id<'user'>;
  permissionId: Id<'permission'> | null;
  /** The accounts it touched or may touch. */
  connectionIds: string[];
}

/** A permission, as an event about it names it. */
export type PermissionFacts = Pick<
  Permission,
  'id' | 'ownerId' | 'holderId' | 'capability' | 'connectionIds' | 'validUntil' | 'once'
>;

interface ExecutionEvent<Effect extends 'read' | 'write'> {
  type: `${Effect}.${ExecutionAuditAction}`;
  execution: ExecutionFacts;
  /** Who made the change: the holder unless said otherwise. */
  actor: string;
  traceId: string | null;
  /** More of the state after it, such as an attachment's indexes. */
  after?: Record<string, unknown>;
}

interface PermissionEvent<Type extends string> {
  type: Type;
  permission: PermissionFacts;
  /** Who made it; null for the server, as when it removed a permission's last account. */
  actor: string | null;
  traceId?: string | null;
}

/** Everything that happened to people's data, as sinks hear it. */
export type AccessEvent =
  /** A capability ran and returned. */
  | { type: 'call.ran'; call: CallFacts }
  /** A capability run was refused or failed, with why. */
  | { type: 'call.refused'; reason: string; call: CallFacts }
  /** A capability run was held back by a limit, the provider's or the deployment's. */
  | { type: 'call.rate_limited'; call: CallFacts }
  /** A read was kept, held for a check, passed on, decided, or an attachment of it handed over. */
  | ExecutionEvent<'read'>
  /** A write was held, passed on, decided, started or finished. */
  | ExecutionEvent<'write'>
  /** A request now waits for its owner. */
  | PermissionEvent<'permission.requested'>
  /** The owner approved a request; it is a permission from now on. */
  | (PermissionEvent<'permission.approved'> & { extends: string | null })
  /** The owner declined a request. */
  | (PermissionEvent<'permission.denied'> & { note: string | null })
  /** The holder took back their request. */
  | PermissionEvent<'permission.withdrawn'>
  /** A permission ended early: by either person, or by the server when its last account went. */
  | (PermissionEvent<'permission.revoked'> & { reason: string | null })
  /** A permission ended because the owner approved a request for longer that replaces it. */
  | (PermissionEvent<'permission.extended'> & { replacement: string })
  /** The owner changed which accounts a permission covers, named as the apps name them. */
  | {
      type: 'permission.accounts_changed';
      permissionId: Id<'permission'>;
      actor: string;
      before: { connector_ids: string[] };
      after: { connector_ids: string[] };
      traceId: string | null;
    }
  /** The owner gave less: fewer parts, an earlier end, or a check on each result. */
  | {
      type: 'permission.narrowed';
      permissionId: Id<'permission'>;
      actor: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      traceId: string | null;
    };

export type AccessEventType = AccessEvent['type'];

/** Hears every event, after the storage wrote its rows. */
export interface AuditSink {
  record(event: AccessEvent): Promise<void>;
}

/** Where a sink that failed is reported; the server's log port. */
export interface EventLog {
  error(event: string, fields?: Record<string, unknown>): void;
}

/** A read's status in the client API's execution statuses. */
export function readStatus(read: Execution): string {
  return read.review === 'pending'
    ? 'pending_review'
    : read.review === 'rejected' || read.review === 'expired'
      ? read.review
      : 'succeeded';
}

/** The access log's row for a call event; null for any other. */
export function accessLogRow(event: AccessEvent): AccessLogEntry | null {
  switch (event.type) {
    case 'call.ran':
      return { ...event.call, outcome: 'ok' };
    case 'call.refused':
      return { ...event.call, outcome: event.reason };
    case 'call.rate_limited':
      return { ...event.call, outcome: 'rate_limited' };
    default:
      return null;
  }
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** What an event about a permission records of it, in the client API's field names. */
function permissionAfter(permission: PermissionFacts, status: Permission['status']) {
  return {
    status,
    owner_user_id: permission.ownerId,
    requester_user_id: permission.holderId,
    capability: permission.capability,
    connector_ids: [...permission.connectionIds],
    valid_until: iso(permission.validUntil),
    once: permission.once,
  };
}

/** The audit trail's row for an event; null for a call, which the access log keeps. */
export function auditRow(event: AccessEvent): NewAuditEvent | null {
  switch (event.type) {
    case 'call.ran':
    case 'call.refused':
    case 'call.rate_limited':
      return null;
    case 'permission.accounts_changed':
    case 'permission.narrowed':
      return {
        actorType: 'user',
        actorId: event.actor,
        action: event.type,
        subjectType: 'permission',
        subjectId: event.permissionId,
        before: event.before,
        after: event.after,
        traceId: event.traceId,
      };
    case 'permission.requested':
    case 'permission.approved':
    case 'permission.denied':
    case 'permission.withdrawn':
    case 'permission.revoked':
    case 'permission.extended': {
      const status = (
        {
          'permission.requested': 'pending',
          'permission.approved': 'approved',
          'permission.denied': 'denied',
          'permission.withdrawn': 'withdrawn',
          'permission.revoked': 'revoked',
          'permission.extended': 'revoked',
        } as const
      )[event.type];
      const extra =
        event.type === 'permission.approved'
          ? { extends: event.extends }
          : event.type === 'permission.denied'
            ? { decision_note: event.note }
            : event.type === 'permission.revoked'
              ? { revoke_reason: event.reason }
              : event.type === 'permission.extended'
                ? { revoke_reason: 'extended', replaced_by: event.replacement }
                : {};
      return {
        actorType: event.actor === null ? 'system' : 'user',
        actorId: event.actor,
        action: event.type,
        subjectType: 'permission',
        subjectId: event.permission.id,
        after: { ...permissionAfter(event.permission, status), ...extra },
        traceId: event.traceId ?? null,
      };
    }
    default: {
      // A read's or write's event, as `execution.<action>`.
      const action = event.type.slice(event.type.indexOf('.') + 1);
      const row = event.execution;
      return {
        actorType: 'user',
        actorId: event.actor,
        action: `execution.${action}`,
        subjectType: 'execution',
        subjectId: row.id,
        after: {
          status: row.status,
          template: row.template,
          owner_user_id: row.ownerId,
          permission_id: row.permissionId,
          // Embassy's account IDs; a read of several accounts names them all.
          connector_ids: row.connectionIds,
          ...event.after,
        },
        traceId: event.traceId,
      };
    }
  }
}

export interface AccessEventsOptions {
  /** Where call events are written (the storage sink); left out, none are. */
  accessLog?: AccessLogStore | undefined;
  /** Where every other event is written (the storage sink); left out, none are. */
  audit?: AuditStore | undefined;
  /**
   * Where a row the access log or the audit trail could not take is kept
   * for `drain` to write later (D245); left out, it is lost and logged.
   */
  outbox?: EventOutboxStore | undefined;
  /** Further sinks, told of each event once the storage has it, in order. */
  sinks?: readonly AuditSink[] | undefined;
  /** Where a failing sink is reported; the console when left out. */
  log?: EventLog | undefined;
  /**
   * Refuse what the storage cannot record: a call whose access-log row
   * fails and cannot be kept in the outbox either (`audit_unavailable`), and
   * a change whose audit event fails. Off by default: the failure is logged,
   * the row kept in the outbox where it can be, and the call or change stands.
   */
  failClosed?: boolean | undefined;
  /** The catalog template a call runs, such as `calendar.read@1`, for the events of reads and writes. */
  templateOf?: ((capability: string, input: unknown) => string | null) | undefined;
}

const consoleLog: EventLog = {
  error: (event, fields) => console.error(event, fields ?? {}),
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class AccessEvents {
  private readonly options: AccessEventsOptions;
  private readonly log: EventLog;

  constructor(options: AccessEventsOptions = {}) {
    this.options = options;
    this.log = options.log ?? consoleLog;
  }

  /** The audit trail the storage sink writes to, if any. */
  get audit(): AuditStore | undefined {
    return this.options.audit;
  }

  /** Whether the deployment refuses what the storage cannot record. */
  get failClosed(): boolean {
    return this.options.failClosed === true;
  }

  /** The catalog template a call runs, when known; never throws. */
  templateOf(capability: string, input: unknown): string | null {
    try {
      return this.options.templateOf?.(capability, input) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Records an event: its row in the storage, then each further sink. A
   * storage failure is logged, and thrown as `audit_unavailable` when the
   * deployment fails closed; a further sink's failure is only logged.
   */
  async emit(event: AccessEvent): Promise<void> {
    const callRow = accessLogRow(event);
    const call = callRow && this.options.accessLog ? callRow : null;
    const row = callRow || !this.options.audit ? null : auditRow(event);
    try {
      if (call) await this.options.accessLog!.record(call);
      else if (row) await this.options.audit!.record(row);
    } catch (error) {
      const kept = await this.keep(call, row);
      this.log.error('audit.not_recorded', {
        event: event.type,
        message: messageOf(error),
        deferred: kept,
      });
      if (!kept && this.failClosed)
        throw new AccessError('audit_unavailable', 'this server could not record the call');
    }
    await this.tell(event);
  }

  /** Keeps a row the storage did not take in the outbox; whether it could. */
  private async keep(call: AccessLogEntry | null, row: NewAuditEvent | null): Promise<boolean> {
    const { outbox } = this.options;
    if (!outbox || (!call && !row)) return false;
    const at = new Date();
    const kept: OutboxRow = call
      ? { kind: 'access', entry: { ...call, at: call.at ?? at } }
      : { kind: 'audit', event: { ...row!, at: row!.at ?? at } };
    try {
      await outbox.add(kept, at);
      return true;
    } catch (error) {
      this.log.error('audit.outbox_failed', { message: messageOf(error) });
      return false;
    }
  }

  /**
   * Writes the rows the outbox keeps, oldest first, for the job (D245): each
   * written goes; the first that fails again is tried later (a minute, then
   * longer) and the rest wait, since the storage is likely still failing.
   * A row written whose removal then fails is written again next time.
   * Returns how many were written and how many still wait.
   */
  async drain(limit = 200): Promise<{ recorded: number; waiting: number }> {
    const { outbox, accessLog, audit } = this.options;
    if (!outbox) return { recorded: 0, waiting: 0 };
    const now = new Date();
    let recorded = 0;
    for (const kept of await outbox.due(now, limit)) {
      try {
        if (kept.row.kind === 'access') await accessLog?.record(kept.row.entry);
        else await audit?.record(kept.row.event);
      } catch (error) {
        this.log.error('audit.not_recorded', { message: messageOf(error), deferred: true });
        const wait = Math.min(60, 2 ** kept.attempts) * 60_000;
        await outbox.defer(kept.id, new Date(now.getTime() + wait)).catch(() => undefined);
        break;
      }
      await outbox.remove(kept.id);
      recorded++;
    }
    return { recorded, waiting: await outbox.count() };
  }

  /**
   * Makes a change and records its event together: the writes `build` names
   * and the event's audit row in one `atomic` write, so both stand or
   * neither does; then the further sinks hear it. Answers null, recording
   * nothing, when the change changed nothing. When the event cannot be
   * written the change is made without it and the failure logged, unless the
   * deployment fails closed, when the error is thrown and nothing is made.
   */
  async change<const W extends readonly Write<unknown>[]>(
    storage: Atomic,
    build: (tx: AtomicWrites) => W,
    event: AccessEvent,
  ): Promise<AtomicResults<W> | null> {
    const row = this.options.audit ? auditRow(event) : null;
    let done: readonly unknown[] | null;
    try {
      done = await storage.atomic((tx) => [...build(tx), ...(row ? [tx.audit.record(row)] : [])]);
      if (done && row) done = done.slice(0, -1);
    } catch (error) {
      if (!row || this.failClosed) throw error;
      // As before the trail and the change were written together: the change
      // stands, and its event waits in the outbox where it can (D245).
      done = await storage.atomic(build);
      const kept = done ? await this.keep(null, row) : false;
      this.log.error('audit.not_recorded', {
        event: event.type,
        message: messageOf(error),
        deferred: kept,
      });
    }
    if (!done) return null;
    await this.tell(event);
    return done as AtomicResults<W>;
  }

  /** Tells the further sinks, in order; each failure is logged, never thrown. */
  private async tell(event: AccessEvent): Promise<void> {
    for (const sink of this.options.sinks ?? []) {
      try {
        await sink.record(event);
      } catch (error) {
        this.log.error('audit.sink_failed', { event: event.type, message: messageOf(error) });
      }
    }
  }

  /**
   * `execution.<action>` for a read, by its holder unless `actor`
   * says otherwise, with its state after the change.
   */
  read(
    read: Execution,
    action: ExecutionAuditAction,
    options: { actor?: string; traceId?: string | null; after?: Record<string, unknown> } = {},
  ): Promise<void> {
    return this.emit({
      type: `read.${action}`,
      execution: {
        id: read.id,
        status: readStatus(read),
        template: this.templateOf(read.capability, read.kept?.input),
        ownerId: read.ownerId,
        permissionId: read.permissionId,
        connectionIds: read.kept?.parts.map((p) => p.connectionId) ?? [],
      },
      actor: options.actor ?? read.holderId,
      traceId: options.traceId ?? null,
      ...(options.after ? { after: options.after } : {}),
    });
  }

  /**
   * `execution.<action>` for a write, by its holder unless `actor`
   * says otherwise, with its state after the change: `input` and the accounts
   * it may run on, from its sealed input, which the caller has open.
   */
  write(
    write: Action,
    action: ExecutionAuditAction,
    payload: { input: unknown; connectionIds: string[] },
    options: { actor?: string; traceId?: string | null } = {},
  ): Promise<void> {
    return this.emit({
      type: `write.${action}`,
      execution: {
        id: write.id,
        status: write.status,
        template: this.templateOf(write.capability, payload.input),
        ownerId: write.ownerId,
        permissionId: write.permissionId,
        connectionIds: payload.connectionIds,
      },
      actor: options.actor ?? write.holderId,
      traceId: options.traceId ?? null,
    });
  }
}

/** A permission as events name it. */
export function permissionFacts(permission: PermissionFacts): PermissionFacts {
  const { id, ownerId, holderId, capability, connectionIds, validUntil, once } = permission;
  return { id, ownerId, holderId, capability, connectionIds, validUntil, once };
}

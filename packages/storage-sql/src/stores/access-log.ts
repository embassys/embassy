import {
  type AccessLogEntry,
  type AccessLogStore,
  type AccessUse,
  type AtomicWrites,
  type AuditStore,
  type EventOutboxStore,
  type NewAuditEvent,
  type OutboxRow,
} from '@embassys/storage';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  max,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { runWrite, sqlWrite, type SqlWrites } from '../atomic.ts';
import { uuidv7 } from '../ids.ts';
import { holds, type StoreContext } from './context.ts';

export function createAuditStores({ db, schema, dialect, now }: StoreContext) {
  const { together } = dialect;
  const accessLog: AccessLogStore = {
    async record(entry) {
      await db.insert(schema.accessLog).values({ ...entry, at: entry.at ?? now() });
    },
    async list(ownerId, { limit = 100 } = {}) {
      return db
        .select()
        .from(schema.accessLog)
        .where(eq(schema.accessLog.ownerId, ownerId))
        .orderBy(desc(schema.accessLog.at), desc(schema.accessLog.id))
        .limit(limit);
    },
    async listAsked(requesterId, { limit = 100 } = {}) {
      return db
        .select()
        .from(schema.accessLog)
        .where(
          and(
            eq(schema.accessLog.requesterId, requesterId),
            ne(schema.accessLog.ownerId, requesterId),
          ),
        )
        .orderBy(desc(schema.accessLog.at), desc(schema.accessLog.id))
        .limit(limit);
    },
    async uses(userId, { role, since, until, permissionId }) {
      const log = schema.accessLog;
      const [mine, other] =
        role === 'owner' ? [log.ownerId, log.requesterId] : [log.requesterId, log.ownerId];
      const rows: (Omit<AccessUse, 'viaLink'> & { shareLinkId: string | null })[] = await db
        .select({
          at: log.at,
          outcome: log.outcome,
          counterpart: other,
          shareLinkId: log.shareLinkId,
        })
        .from(log)
        .where(
          and(
            eq(mine, userId),
            gte(log.at, since),
            lt(log.at, until),
            permissionId
              ? or(holds(log.permissionId, permissionId), holds(log.shareLinkId, permissionId))
              : undefined,
          ),
        )
        .orderBy(log.at);
      return rows.map(({ shareLinkId, ...use }) => ({ ...use, viaLink: shareLinkId !== null }));
    },
    async page(filter) {
      const log = schema.accessLog;
      const { before } = filter;
      return db
        .select()
        .from(log)
        .where(
          and(
            or(isNotNull(log.permissionId), isNotNull(log.shareLinkId)),
            filter.ownerId ? eq(log.ownerId, filter.ownerId) : undefined,
            filter.requesterId ? eq(log.requesterId, filter.requesterId) : undefined,
            filter.permissionId
              ? or(
                  holds(log.permissionId, filter.permissionId),
                  holds(log.shareLinkId, filter.permissionId),
                )
              : undefined,
            filter.connectionId ? eq(log.connectionId, filter.connectionId) : undefined,
            filter.capabilities ? inArray(log.capability, filter.capabilities) : undefined,
            filter.actor ? eq(log.actor, filter.actor) : undefined,
            filter.auto ? isNotNull(log.auto) : undefined,
            filter.outcomes ? inArray(log.outcome, filter.outcomes) : undefined,
            filter.exceptOutcomes?.length
              ? notInArray(log.outcome, filter.exceptOutcomes)
              : undefined,
            filter.since ? gte(log.at, filter.since) : undefined,
            filter.until ? lt(log.at, filter.until) : undefined,
            before
              ? or(lt(log.at, before.at), and(eq(log.at, before.at), lt(log.id, before.id)))
              : undefined,
          ),
        )
        .orderBy(desc(log.at), desc(log.id))
        .limit(filter.limit);
    },
    async lastUses(requesterId) {
      const log = schema.accessLog;
      const rows: { actor: string; at: Date | null }[] = await db
        .select({ actor: log.actor, at: max(log.at) })
        .from(log)
        .where(eq(log.requesterId, requesterId))
        .groupBy(log.actor);
      return new Map(rows.flatMap(({ actor, at }) => (at ? [[actor, at] as const] : [])));
    },
    async lastUsesOn(ids, party) {
      if (ids.length === 0) return new Map();
      const log = schema.accessLog;
      const rows = await db
        .select({ permissionId: log.permissionId, actor: log.actor, at: max(log.at) })
        .from(log)
        .where(
          and(
            inArray(log.permissionId, ids),
            eq(log.outcome, 'ok'),
            party ? or(eq(log.ownerId, party), eq(log.requesterId, party)) : undefined,
          ),
        )
        .groupBy(log.permissionId, log.actor);
      return new Map(
        rows.flatMap(({ permissionId, actor, at }) =>
          at ? [[`${permissionId} ${actor}`, at] as const] : [],
        ),
      );
    },
  };

  const events = schema.auditEvents;
  const auditWrites: SqlWrites<AtomicWrites['audit']> = {
    record: (...args) => {
      const [event] = args;
      // The time is taken as it is built, so an event written with others has one.
      const occurredAt = event.at ?? now();
      return sqlWrite('audit.record', args, {
        statements: (d) => [
          d.insert(events).values({
            occurredAt,
            actorType: event.actorType,
            actorId: event.actorId,
            action: event.action,
            subjectType: event.subjectType,
            subjectId: event.subjectId,
            before: event.before ?? null,
            after: event.after ?? null,
            traceId: event.traceId ?? null,
            ipHash: event.ipHash ?? null,
          }),
        ],
        read: () => undefined,
      });
    },
  };
  // Records the storage could not write when they happened (D245).
  const outbox = schema.eventOutbox;
  /** A kept row as JSON, its time as text, and back. */
  const keptRow = (row: OutboxRow): Record<string, unknown> =>
    row.kind === 'access'
      ? { ...row.entry, at: row.entry.at.toISOString() }
      : { ...row.event, at: row.event.at.toISOString() };
  const revived = (kind: 'access' | 'audit', raw: Record<string, unknown>): OutboxRow => {
    const at = new Date(raw.at as string);
    return kind === 'access'
      ? { kind, entry: { ...(raw as unknown as AccessLogEntry), at } }
      : { kind, event: { ...(raw as unknown as NewAuditEvent), at } };
  };
  const eventOutbox: EventOutboxStore = {
    async add(row, at) {
      await db
        .insert(outbox)
        .values({ id: uuidv7(), kind: row.kind, row: keptRow(row), dueAt: at, createdAt: at });
    },
    async due(at, limit) {
      const rows = await db
        .select()
        .from(outbox)
        .where(lte(outbox.dueAt, at))
        .orderBy(asc(outbox.dueAt), asc(outbox.id))
        .limit(limit);
      return rows.map((row) => ({
        id: row.id,
        row: revived(row.kind, row.row),
        attempts: row.attempts,
        createdAt: row.createdAt,
      }));
    },
    async remove(id) {
      await db.delete(outbox).where(eq(outbox.id, id));
    },
    async defer(id, until) {
      await db
        .update(outbox)
        .set({ dueAt: until, attempts: sql`${outbox.attempts} + 1` })
        .where(eq(outbox.id, id));
    },
    async count() {
      const [row] = await db.select({ n: count() }).from(outbox);
      return Number(row?.n ?? 0);
    },
  };

  // Staged attachment uploads and their default DB-backed sealed byte chunks (D271).
  const audit: AuditStore = {
    record: (...args) => runWrite(db, together, auditWrites.record(...args)),
    async list(filter) {
      return db
        .select()
        .from(events)
        .where(
          and(
            filter.subjectType ? eq(events.subjectType, filter.subjectType) : undefined,
            filter.subjectId ? eq(events.subjectId, filter.subjectId) : undefined,
            filter.actorId ? eq(events.actorId, filter.actorId) : undefined,
            filter.action ? eq(events.action, filter.action) : undefined,
          ),
        )
        .orderBy(desc(events.occurredAt), desc(events.id))
        .limit(filter.limit);
    },
  };

  return { accessLog, audit, auditWrites, eventOutbox };
}

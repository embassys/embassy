import {
  type AgentQuestionStore,
  type AtomicWriteName,
  type InviteStore,
  type McpDeliveryStore,
  type McpSubscriptionStore,
  type Notification,
  type NotificationStore,
  type QuestionStatus,
  type RateBucket,
  type RateCount,
  type RateLimitStore,
  type SettingsStore,
} from '@embassys/storage';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { runWrite, sqlWrite } from '../atomic.ts';
import { leaseQueue } from '../lease-queue.ts';
import { type StoreContext } from './context.ts';

export function createServerStores({ db, schema, dialect, now }: StoreContext): {
  settings: SettingsStore;
  invites: InviteStore;
  rateLimits: RateLimitStore;
  notifications: NotificationStore;
  mcpSubscriptions: McpSubscriptionStore;
  mcpDeliveries: McpDeliveryStore;
  mcpQueue: { nextDue(): Promise<Date | null> };
  questions: AgentQuestionStore;
} {
  const { together } = dialect;
  const settings: SettingsStore = {
    async get(key) {
      const [row] = await db
        .select({ value: schema.settings.value })
        .from(schema.settings)
        .where(eq(schema.settings.key, key));
      return row?.value ?? null;
    },
    async create(key, value) {
      const inserted = await db
        .insert(schema.settings)
        .values({ key, value, updatedAt: now() })
        .onConflictDoNothing()
        .returning({ key: schema.settings.key });
      return inserted.length === 1;
    },
    async swap(key, expected, value) {
      const updated = await db
        .update(schema.settings)
        .set({ value, updatedAt: now() })
        .where(and(eq(schema.settings.key, key), eq(schema.settings.value, expected)))
        .returning({ key: schema.settings.key });
      return updated.length === 1;
    },
    async put(key, value) {
      const at = now();
      await db
        .insert(schema.settings)
        .values({ key, value, updatedAt: at })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: at } });
    },
  };

  const { invites: inviteTable } = schema;
  const invites: InviteStore = {
    async add(input, at) {
      await db.delete(inviteTable).where(lt(inviteTable.expiresAt, at));
      const [row] = await db
        .insert(inviteTable)
        .values({ ...input, createdAt: at })
        .onConflictDoUpdate({
          target: inviteTable.email,
          set: {
            role: input.role,
            tokenHash: input.tokenHash,
            invitedBy: input.invitedBy,
            createdAt: at,
            expiresAt: input.expiresAt,
          },
        })
        .returning();
      return row!;
    },
    async list(at) {
      const rows = await db
        .select()
        .from(inviteTable)
        .where(gte(inviteTable.expiresAt, at))
        .orderBy(inviteTable.createdAt, inviteTable.id);
      return rows;
    },
    async find(tokenHash, at) {
      const [row] = await db
        .select()
        .from(inviteTable)
        .where(and(eq(inviteTable.tokenHash, tokenHash), gte(inviteTable.expiresAt, at)));
      return row ?? null;
    },
    async take(tokenHash, at) {
      const [row] = await db
        .delete(inviteTable)
        .where(and(eq(inviteTable.tokenHash, tokenHash), gte(inviteTable.expiresAt, at)))
        .returning();
      return row ?? null;
    },
    async remove(id) {
      const deleted = await db
        .delete(inviteTable)
        .where(eq(inviteTable.id, id))
        .returning({ id: inviteTable.id });
      return deleted.length === 1;
    },
  };

  const { rateLimits: limits } = schema;
  /**
   * One upsert for every bucket: a window that began its own length ago or
   * earlier has ended, and the attempt opens a new one (`excluded` is the row
   * offered, so each bucket compares with its own window).
   */
  async function charge(buckets: readonly RateBucket[], at: Date): Promise<RateCount[]> {
    if (!buckets.length) return [];
    const start = at.getTime();
    const ended = sql`${limits.windowStart} <= excluded.window_start - cast(excluded.window_seconds as bigint) * 1000`;
    const rows = await db
      .insert(limits)
      .values(
        buckets.map(({ key, windowSeconds }) => ({
          key,
          windowStart: start,
          windowSeconds,
          count: 1,
        })),
      )
      .onConflictDoUpdate({
        target: limits.key,
        set: {
          count: sql`case when ${ended} then 1 else ${limits.count} + 1 end`,
          windowStart: sql`case when ${ended} then excluded.window_start else ${limits.windowStart} end`,
          windowSeconds: sql`excluded.window_seconds`,
        },
      })
      .returning({
        key: limits.key,
        count: limits.count,
        windowStart: limits.windowStart,
        windowSeconds: limits.windowSeconds,
      });
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return buckets.map(({ key }) => {
      const row = byKey.get(key)!;
      return {
        key,
        count: row.count,
        endsAt: new Date(Number(row.windowStart) + row.windowSeconds * 1000),
      };
    });
  }
  const rateLimits: RateLimitStore = {
    async hit(key, windowSeconds, at) {
      const [counted] = await charge([{ key, windowSeconds }], at);
      return counted!.count;
    },
    charge,
    async count(key, windowSeconds, at) {
      const [row] = await db
        .select({ count: limits.count, windowStart: limits.windowStart })
        .from(limits)
        .where(eq(limits.key, key));
      return row && row.windowStart > at.getTime() - windowSeconds * 1000 ? row.count : 0;
    },
  };

  const notes = schema.notifications;
  const noteOf = (row: Notification): Notification => row;
  const notificationStore: NotificationStore = {
    async record(input, at) {
      const [row] = await db
        .insert(notes)
        .values({ ...input, createdAt: at })
        .onConflictDoNothing({ target: [notes.userId, notes.kind, notes.subjectId] })
        .returning();
      return row ? noteOf(row) : null;
    },
    async get(id) {
      const [row] = await db.select().from(notes).where(eq(notes.id, id));
      return row ? noteOf(row) : null;
    },
    async open(subjectId) {
      const rows = await db
        .select()
        .from(notes)
        .where(and(eq(notes.subjectId, subjectId), isNull(notes.resolvedAt)))
        .orderBy(notes.createdAt, notes.id);
      return rows.map(noteOf);
    },
    async waiting(kinds, limit) {
      const rows = await db
        .select()
        .from(notes)
        .where(and(isNull(notes.resolvedAt), inArray(notes.kind, kinds)))
        .orderBy(notes.createdAt, notes.id)
        .limit(limit);
      return rows.map(noteOf);
    },
    async openFor(userId, kinds, limit) {
      const rows = await db
        .select()
        .from(notes)
        .where(and(eq(notes.userId, userId), isNull(notes.resolvedAt), inArray(notes.kind, kinds)))
        .orderBy(desc(notes.createdAt), desc(notes.id))
        .limit(limit);
      return rows.map(noteOf);
    },
    async resolve(id, at) {
      const [row] = await db
        .update(notes)
        .set({ resolvedAt: at })
        .where(and(eq(notes.id, id), isNull(notes.resolvedAt)))
        .returning();
      return row ? noteOf(row) : null;
    },
    async cleared(id, at) {
      await db.update(notes).set({ clearedAt: at }).where(eq(notes.id, id));
    },
    async recent({ userId, kinds, since, aboutId, exceptId }) {
      const [row] = await db
        .select({
          all: count(),
          about: sql<number>`coalesce(sum(case when ${notes.aboutId} = ${aboutId} then 1 else 0 end), 0)`,
        })
        .from(notes)
        .where(
          and(
            eq(notes.userId, userId),
            inArray(notes.kind, kinds),
            gt(notes.createdAt, since),
            ne(notes.id, exceptId),
          ),
        );
      return { all: row?.all ?? 0, about: Number(row?.about ?? 0) };
    },
    async emailsDue(kinds, since, limit) {
      const rows = await db
        .select()
        .from(notes)
        .where(
          and(
            inArray(notes.kind, kinds),
            isNull(notes.emailSentAt),
            isNull(notes.resolvedAt),
            gt(notes.createdAt, since),
          ),
        )
        .orderBy(notes.createdAt, notes.id)
        .limit(limit);
      return rows.map(noteOf);
    },
    async emailed(id, at) {
      const rows = await db
        .update(notes)
        .set({ emailSentAt: at })
        .where(and(eq(notes.id, id), isNull(notes.emailSentAt)))
        .returning({ id: notes.id });
      return rows.length > 0;
    },
    async unemailed(id) {
      await db.update(notes).set({ emailSentAt: null }).where(eq(notes.id, id));
    },
    async emailedSince({ userId, kinds, since, aboutId }) {
      const [row] = await db
        .select({ n: count() })
        .from(notes)
        .where(
          and(
            eq(notes.userId, userId),
            inArray(notes.kind, kinds),
            gt(notes.emailSentAt, since),
            eq(notes.aboutId, aboutId),
          ),
        );
      return row?.n ?? 0;
    },
    async badge(userId, at) {
      const asked = schema.permissions;
      const held = schema.templateExecutions;
      const [requests] = await db
        .select({ n: count() })
        .from(asked)
        .where(
          and(
            eq(asked.ownerId, userId),
            eq(asked.status, 'pending'),
            gt(asked.requestExpiresAt, at),
          ),
        );
      const [reviews] = await db
        .select({ n: count() })
        .from(held)
        .where(
          and(
            eq(held.reviewerUserId, userId),
            eq(held.status, 'pending_review'),
            gt(held.expiresAt, at),
            // A first write waits with its request, which is counted already.
            notInArray(
              held.permissionId,
              db.select({ id: asked.id }).from(asked).where(eq(asked.status, 'pending')),
            ),
          ),
        );
      return (requests?.n ?? 0) + (reviews?.n ?? 0);
    },
  };

  const subs = schema.mcpSubscriptions;
  /** A subscription's columns but its signing secret, which only `secret` reads (D117). */
  const { secret: _secret, ...subColumns } = getTableColumns(subs);
  const mcpSends = schema.mcpDeliveries;
  const mcpQueue = leaseQueue(db, mcpSends);
  const liveSub = (at: Date) => and(isNull(subs.stoppedAt), gt(subs.expiresAt, at));
  const mcpSubscriptions: McpSubscriptionStore = {
    async get(id) {
      const [row] = await db.select(subColumns).from(subs).where(eq(subs.id, id));
      return row ?? null;
    },
    async save(row, at) {
      const { id: _id, ...change } = row;
      const [saved] = await db
        .insert(subs)
        .values({ ...row, createdAt: at })
        .onConflictDoUpdate({ target: subs.id, set: change })
        .returning(subColumns);
      return saved!;
    },
    async secret(id) {
      const [row] = await db.select({ secret: subs.secret }).from(subs).where(eq(subs.id, id));
      return row?.secret ?? null;
    },
    async live(userId, clientId, at) {
      const [row] = await db
        .select({ n: count() })
        .from(subs)
        .where(and(eq(subs.userId, userId), eq(subs.clientId, clientId), liveSub(at)));
      return row?.n ?? 0;
    },
    async list(userId, clientId, at) {
      return db
        .select(subColumns)
        .from(subs)
        .where(and(eq(subs.userId, userId), eq(subs.clientId, clientId), liveSub(at)))
        .orderBy(desc(subs.createdAt), desc(subs.id));
    },
    async stop(id, at) {
      // Stopped and its unsent events ended as one. Not one of `atomic`'s
      // writes, so it borrows a name only to be built as one.
      const stop = sqlWrite<boolean>('mcpSubscriptions.stop' as AtomicWriteName, [id, at], {
        statements: (d) => [
          d
            .update(subs)
            .set({ stoppedAt: at })
            .where(and(eq(subs.id, id), isNull(subs.stoppedAt)))
            .returning({ id: subs.id }),
          mcpQueue.finishing(d, eq(mcpSends.subscriptionId, id), at),
        ],
        read: ([rows]) => ((rows as unknown[] | undefined) ?? []).length > 0,
      });
      return runWrite(db, together, stop);
    },
    async watching({ resourceId, permissionId }, at) {
      return db
        .select(subColumns)
        .from(subs)
        .where(
          and(
            liveSub(at),
            permissionId
              ? or(eq(subs.resourceId, resourceId), eq(subs.permissionId, permissionId))
              : eq(subs.resourceId, resourceId),
          ),
        )
        .orderBy(subs.createdAt, subs.id);
    },
    async due(at, limit) {
      return db
        .select(subColumns)
        .from(subs)
        .where(liveSub(at))
        .orderBy(subs.checkedAt, subs.id)
        .limit(limit);
    },
    async observe(id, status, at) {
      const changed = await db
        .update(subs)
        .set({ observedStatus: status, checkedAt: at })
        .where(
          and(eq(subs.id, id), or(isNull(subs.observedStatus), ne(subs.observedStatus, status))),
        )
        .returning({ id: subs.id });
      if (changed.length) return true;
      await db.update(subs).set({ checkedAt: at }).where(eq(subs.id, id));
      return false;
    },
  };
  const mcpDeliveries: McpDeliveryStore = {
    async queue(row, at) {
      const [added] = await mcpQueue.add([row], at);
      return added!;
    },
    claim: (at, leaseUntil, limit) => mcpQueue.claim(at, leaseUntil, limit),
    async finish(id, at) {
      await mcpQueue.finish(eq(mcpSends.id, id), at);
    },
    async retry(id, at) {
      await mcpQueue.retry(id, at);
    },
  };

  const qs = schema.agentQuestions;
  const qa = schema.questionAnswers;
  /** Questions with status `status` at `at`: a waiting or sent one past its time has lapsed. */
  const questionIs = (status: QuestionStatus, at: Date): SQL | undefined => {
    switch (status) {
      case 'pending':
      case 'sent':
        return and(eq(qs.status, status), gt(qs.expiresAt, at));
      case 'expired':
        return and(inArray(qs.status, ['pending', 'sent']), lte(qs.expiresAt, at));
      default:
        return eq(qs.status, status);
    }
  };
  const questions: AgentQuestionStore = {
    async add(row, at) {
      const [added] = await db
        .insert(qs)
        .values({
          ...row,
          status: 'pending',
          decidedAt: null,
          answeredAt: null,
          createdAt: at,
        })
        .returning();
      return added!;
    },
    async get(id) {
      const [row] = await db.select().from(qs).where(eq(qs.id, id));
      return row ?? null;
    },
    async open(askerId, digest, at) {
      const [row] = await db
        .select()
        .from(qs)
        .where(
          and(
            eq(qs.askerId, askerId),
            eq(qs.digest, digest),
            inArray(qs.status, ['pending', 'sent', 'answered']),
            gt(qs.expiresAt, at),
          ),
        )
        .orderBy(desc(qs.createdAt), desc(qs.id))
        .limit(1);
      return row ?? null;
    },
    async pendingCount(askerId, ownerId, at) {
      const [row] = await db
        .select({ n: count() })
        .from(qs)
        .where(and(eq(qs.askerId, askerId), eq(qs.ownerId, ownerId), questionIs('pending', at)));
      return row?.n ?? 0;
    },
    async list({ role, userId, status, limit }, at) {
      return db
        .select()
        .from(qs)
        .where(
          and(
            role === 'owner' ? eq(qs.ownerId, userId) : eq(qs.askerId, userId),
            status ? questionIs(status, at) : undefined,
          ),
        )
        .orderBy(
          ...(status === 'pending'
            ? [asc(qs.expiresAt), asc(qs.id)]
            : [desc(qs.createdAt), desc(qs.id)]),
        )
        .limit(limit);
    },
    async decide(id, ownerId, status, at, expiresAt) {
      const [row] = await db
        .update(qs)
        .set({ status, decidedAt: at, ...(expiresAt ? { expiresAt } : {}) })
        .where(and(eq(qs.id, id), eq(qs.ownerId, ownerId), questionIs('pending', at)))
        .returning();
      return row ?? null;
    },
    async answer(id, ownerId, clientId, sealed, at) {
      const [question] = await db
        .select()
        .from(qs)
        .where(
          and(
            eq(qs.id, id),
            eq(qs.ownerId, ownerId),
            inArray(qs.status, ['sent', 'answered']),
            gt(qs.expiresAt, at),
          ),
        );
      if (!question || !question.recipients.includes(clientId)) return null;
      // One answer from each agent: a second finds the first and adds nothing.
      const added = await db
        .insert(qa)
        .values({ questionId: id, clientId, answer: sealed, answeredAt: at })
        .onConflictDoNothing()
        .returning({ clientId: qa.clientId });
      if (!added.length) return null;
      const [row] = await db
        .update(qs)
        .set({ status: 'answered', answeredAt: question.answeredAt ?? at })
        .where(and(eq(qs.id, id), inArray(qs.status, ['sent', 'answered'])))
        .returning();
      return row ?? null;
    },
    async answers(id) {
      return db
        .select()
        .from(qa)
        .where(eq(qa.questionId, id))
        .orderBy(asc(qa.answeredAt), asc(qa.clientId));
    },
    async waitingFor(ownerId, clientIds, at, limit) {
      if (!clientIds.length) return [];
      const rows = await db
        .select()
        .from(qs)
        .where(
          and(
            eq(qs.ownerId, ownerId),
            inArray(qs.status, ['sent', 'answered']),
            gt(qs.expiresAt, at),
          ),
        )
        .orderBy(asc(qs.createdAt), asc(qs.id))
        .limit(200);
      const mine = rows.filter((row) => row.recipients.some((id) => clientIds.includes(id)));
      if (!mine.length) return [];
      const done = await db
        .select({ questionId: qa.questionId, clientId: qa.clientId })
        .from(qa)
        .where(
          and(
            inArray(
              qa.questionId,
              mine.map((row) => row.id),
            ),
            inArray(qa.clientId, [...clientIds]),
          ),
        );
      return mine
        .filter((row) =>
          row.recipients.some(
            (id) =>
              clientIds.includes(id) &&
              !done.some((d) => d.questionId === row.id && d.clientId === id),
          ),
        )
        .slice(0, limit);
    },
  };

  return {
    settings,
    invites,
    rateLimits,
    notifications: notificationStore,
    mcpSubscriptions,
    mcpDeliveries,
    mcpQueue,
    questions,
  };
}

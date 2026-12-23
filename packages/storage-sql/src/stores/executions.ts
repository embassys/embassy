import {
  type Action,
  type ActionStatus,
  type ActionStore,
  type AtomicWrites,
  type AttachmentUpload,
  type AttachmentUploadStore,
  type AutoDecision,
  type Execution,
  type ExecutionReview,
  type ExecutionStore,
  type Id,
  type Kept,
} from '@embassys/storage';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  or,
  sql,
} from 'drizzle-orm';
import { runWrite, sqlWrite, type SqlWrites } from '../atomic.ts';
import { type Run, type StoreContext } from './context.ts';

const byDispatch = (a: Action, b: Action) =>
  (a.dispatchedAt?.getTime() ?? 0) - (b.dispatchedAt?.getTime() ?? 0) || a.id.localeCompare(b.id);

export function createExecutionStores({ db, schema, dialect }: StoreContext) {
  const { together } = dialect;
  // `executions` are its two views, each only ever seeing its own `effect`.
  const runs = schema.templateExecutions;
  const writes = eq(runs.effect, 'mutation');
  // Both kinds of hold can still expire or be cancelled before dispatch.
  const held = and(
    writes,
    inArray(runs.status, ['pending_review', 'running']),
    isNull(runs.dispatchedAt),
  );
  const reads = eq(runs.effect, 'read');
  /** While the holder checks a write first, the owner checks it after (`then_owner`). */
  const thenOwner = dialect.jsonFlag(runs.requestMeta, 'then_owner');
  /** The write's sealed input goes once it can no longer be sent; what else it keeps stays. */
  const dropInput = dialect.jsonOrNull(dialect.jsonDrop(runs.requestMeta, 'sealed'));
  const action = (row: Run): Action => {
    const meta = row.requestMeta as {
      then_owner?: boolean;
      auto?: AutoDecision;
      purpose?: string;
    } | null;
    return {
      id: row.id as Id<'action'>,
      permissionId: row.permissionId!,
      ownerId: row.ownerUserId,
      holderId: row.requesterUserId,
      capability: row.capability,
      key: row.idempotencyHash!,
      status: row.status as ActionStatus,
      receipt: row.resultRef,
      error: row.code,
      requestedBy: row.clientId,
      holderCheck: meta?.then_owner === true,
      createdAt: row.createdAt,
      reviewExpiresAt: row.expiresAt,
      decidedAt: row.decidedAt,
      dispatchedAt: row.dispatchedAt,
      ...(meta?.auto ? { auto: meta.auto } : {}),
      ...(meta?.purpose ? { purpose: meta.purpose } : {}),
    };
  };
  const actionWrites: SqlWrites<AtomicWrites['actions']> = {
    settle: (...args) => {
      const [permissionId, status, at, ids] = args;
      return sqlWrite('actions.settle', args, {
        statements: (d) =>
          ids?.length === 0
            ? null
            : [
                d
                  .update(runs)
                  .set({ status, requestMeta: dropInput, decidedAt: at })
                  .where(
                    and(
                      held,
                      eq(runs.permissionId, permissionId),
                      ids ? inArray(runs.id, ids) : undefined,
                    ),
                  ),
              ],
        read: () => undefined,
      });
    },
  };
  const actions: ActionStore = {
    async hold(input, at) {
      // Holds nobody confirmed in time lapse, and their inputs go.
      await db
        .update(runs)
        .set({ status: 'expired', requestMeta: dropInput })
        .where(and(held, lte(runs.expiresAt, at)));
      const [created] = await db
        .insert(runs)
        .values({
          permissionId: input.permissionId,
          ownerUserId: input.ownerId,
          requesterUserId: input.holderId,
          reviewerUserId: input.holderCheck ? input.holderId : input.ownerId,
          clientId: input.requestedBy,
          capability: input.capability,
          effect: 'mutation',
          idempotencyHash: input.key,
          status: 'pending_review',
          requestMeta: {
            sealed: input.sealed,
            ...(input.holderCheck ? { then_owner: true } : {}),
            ...(input.auto ? { auto: input.auto } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}),
          },
          expiresAt: input.reviewExpiresAt,
          createdAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (created) return { action: action(created), created: true };
      const [same] = await db
        .select()
        .from(runs)
        .where(
          and(
            writes,
            eq(runs.permissionId, input.permissionId),
            eq(runs.idempotencyHash, input.key),
            inArray(runs.status, ['pending_review', 'running', 'succeeded', 'unknown']),
          ),
        );
      return { action: action(same!), created: false };
    },
    async get(id, party) {
      const [row] = await db
        .select()
        .from(runs)
        .where(
          and(
            writes,
            eq(runs.id, id),
            party ? or(eq(runs.ownerUserId, party), eq(runs.requesterUserId, party)) : undefined,
          ),
        );
      return row ? action(row) : null;
    },
    async input(id) {
      const [row] = await db
        .select({ meta: runs.requestMeta })
        .from(runs)
        .where(and(writes, eq(runs.id, id)));
      return (row?.meta as { sealed?: string } | null)?.sealed ?? null;
    },
    async latest(permissionId, key) {
      const [row] = await db
        .select()
        .from(runs)
        .where(and(writes, eq(runs.permissionId, permissionId), eq(runs.idempotencyHash, key)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1);
      return row ? action(row) : null;
    },
    async list(query) {
      const rows = await db
        .select()
        .from(runs)
        .where(
          and(
            writes,
            'permissionId' in query
              ? eq(runs.permissionId, query.permissionId)
              : 'ownerId' in query
                ? and(eq(runs.ownerUserId, query.ownerId), eq(runs.status, query.status))
                : and(eq(runs.requesterUserId, query.holderId), eq(runs.status, query.status)),
          ),
        )
        .orderBy(runs.createdAt, runs.id);
      return rows.map(action);
    },
    async start(id, ownerId, at, sealed, dispatch) {
      const [row] = await db
        .update(runs)
        .set({
          status: 'running',
          decidedAt: at,
          dispatchedAt: dispatch === 'defer' ? null : at,
          ...(sealed !== undefined
            ? { requestMeta: dialect.jsonSet(runs.requestMeta, 'sealed', sealed) }
            : {}),
        })
        .where(
          and(
            writes,
            eq(runs.id, id),
            eq(runs.ownerUserId, ownerId),
            eq(runs.reviewerUserId, ownerId),
            not(thenOwner),
            eq(runs.status, 'pending_review'),
            gt(runs.expiresAt, at),
          ),
        )
        .returning();
      return row ? action(row) : null;
    },
    async claim(id, holderId, clientId, at) {
      const [row] = await db
        .update(runs)
        .set({ dispatchedAt: at })
        .where(
          and(
            writes,
            eq(runs.id, id),
            eq(runs.requesterUserId, holderId),
            eq(runs.clientId, clientId),
            eq(runs.status, 'running'),
            isNull(runs.dispatchedAt),
            gt(runs.expiresAt, at),
          ),
        )
        .returning();
      return row ? action(row) : null;
    },
    async pass(id, holderId, at) {
      const [row] = await db
        .update(runs)
        .set({
          reviewerUserId: sql`${runs.ownerUserId}`,
          requestMeta: dialect.jsonDrop(runs.requestMeta, 'then_owner'),
        })
        .where(
          and(
            writes,
            eq(runs.id, id),
            eq(runs.requesterUserId, holderId),
            thenOwner,
            eq(runs.status, 'pending_review'),
            gt(runs.expiresAt, at),
          ),
        )
        .returning();
      return row ? action(row) : null;
    },
    async finish(id, outcome) {
      const [row] = await db
        .update(runs)
        .set(
          outcome.status === 'succeeded'
            ? { status: 'succeeded', resultRef: outcome.receipt, requestMeta: dropInput }
            : outcome.status === 'failed'
              ? { status: 'failed', code: outcome.error, requestMeta: dropInput }
              : // Kept, so the job can ask the provider what became of it (D244).
                { status: 'unknown', code: outcome.error },
        )
        .where(
          and(writes, eq(runs.id, id), eq(runs.status, 'running'), isNotNull(runs.dispatchedAt)),
        )
        .returning();
      return row ? action(row) : null;
    },
    async lapse(before, limit) {
      const stuck = and(writes, eq(runs.status, 'running'), lte(runs.dispatchedAt, before));
      const rows = await db
        .update(runs)
        .set({ status: 'unknown', code: 'interrupted' })
        .where(
          and(
            stuck,
            inArray(
              runs.id,
              db
                .select({ id: runs.id })
                .from(runs)
                .where(stuck)
                .orderBy(runs.dispatchedAt, runs.id)
                .limit(limit),
            ),
          ),
        )
        .returning();
      return rows.map(action).sort(byDispatch);
    },
    async unresolved(limit) {
      const rows = await db
        .select()
        .from(runs)
        .where(and(writes, eq(runs.status, 'unknown'), sql`${runs.requestMeta} is not null`))
        .orderBy(runs.dispatchedAt, runs.id)
        .limit(limit);
      // A row whose meta lost its input (`then_owner` alone) has nothing to ask with.
      return rows.filter((row) => (row.requestMeta as { sealed?: string }).sealed).map(action);
    },
    async resolve(id, outcome) {
      const [row] = await db
        .update(runs)
        .set(
          outcome.status === 'succeeded'
            ? { status: 'succeeded', resultRef: outcome.receipt, requestMeta: dropInput }
            : { status: 'failed', code: outcome.error, requestMeta: dropInput },
        )
        .where(and(writes, eq(runs.id, id), eq(runs.status, 'unknown')))
        .returning();
      return row ? action(row) : null;
    },
    async reject(id, userId, at) {
      const [row] = await db
        .update(runs)
        .set({ status: 'rejected', requestMeta: dropInput, decidedAt: at })
        .where(
          and(
            writes,
            eq(runs.id, id),
            eq(runs.status, 'pending_review'),
            // Whoever checks it now: the holder while they check it first, the owner after.
            eq(runs.reviewerUserId, userId),
          ),
        )
        .returning();
      return row ? action(row) : null;
    },
    settle: (...args) => runWrite(db, together, actionWrites.settle(...args)),
  };

  /** A held attachment's key, naming the download. */
  const attachmentKey = (parentId: string, recordIndex: number, attachmentIndex: number) =>
    `attachment:${parentId}:${recordIndex}:${attachmentIndex}`;
  /** A read's review, from its status: held, refused, or released once decided or at once. */
  const review = (row: Run): ExecutionReview | null =>
    row.status === 'pending_review'
      ? 'pending'
      : row.status === 'rejected' || row.status === 'expired'
        ? row.status
        : row.decidedAt
          ? 'approved'
          : null;
  const execution = (row: Run): Execution => {
    const meta = row.requestMeta as {
      input?: Record<string, unknown>;
      then_owner?: boolean;
      auto?: AutoDecision;
      purpose?: string;
    } | null;
    const { attachment, ...ref } = (row.resultRef ?? {}) as Omit<Kept, 'input'> & {
      attachment?: { index: number; content_digest: string };
    };
    return {
      id: row.id as Id<'execution'>,
      ownerId: row.ownerUserId,
      holderId: row.requesterUserId,
      clientId: row.clientId!,
      permissionId: row.permissionId,
      capability: row.capability,
      fingerprint: row.fingerprint!,
      parentId: row.parentId,
      recordIndex: row.recordIndex,
      kept: row.resultRef ? { input: meta?.input ?? {}, ...ref } : null,
      review: review(row),
      reviewerId: row.reviewerUserId,
      thenOwner: meta?.then_owner === true,
      attachment: attachment
        ? { index: attachment.index, sha256: attachment.content_digest }
        : null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      ...(meta?.auto ? { auto: meta.auto } : {}),
      ...(meta?.purpose ? { purpose: meta.purpose } : {}),
    };
  };
  const executions: ExecutionStore = {
    async create(input, at) {
      if (input.permissionId)
        await db
          .delete(runs)
          .where(
            and(
              reads,
              eq(runs.permissionId, input.permissionId),
              eq(runs.requesterUserId, input.holderId),
              eq(runs.clientId, input.clientId),
              eq(runs.capability, input.capability),
              eq(runs.fingerprint, input.fingerprint),
              isNull(runs.parentId),
              lte(runs.expiresAt, at),
            ),
          );
      const held = input.review === 'pending';
      const kept = input.kept
        ? (({ input: inputs, ...ref }) => ({ inputs, ref }))(input.kept)
        : null;
      const [created] = await db
        .insert(runs)
        .values({
          permissionId: input.permissionId,
          ownerUserId: input.ownerId,
          requesterUserId: input.holderId,
          reviewerUserId: held ? (input.reviewerId ?? input.holderId) : input.ownerId,
          clientId: input.clientId,
          capability: input.capability,
          effect: 'read',
          fingerprint: input.fingerprint,
          status: held ? 'pending_review' : 'succeeded',
          requestMeta:
            kept || (held && input.thenOwner) || input.auto || input.purpose
              ? {
                  ...(kept ? { input: kept.inputs } : {}),
                  ...(held && input.thenOwner ? { then_owner: true } : {}),
                  ...(input.auto ? { auto: input.auto } : {}),
                  ...(input.purpose ? { purpose: input.purpose } : {}),
                }
              : null,
          // A held attachment keeps `result_ref.attachment` beside its record.
          resultRef: kept
            ? {
                ...kept.ref,
                ...(input.attachment
                  ? {
                      attachment: {
                        index: input.attachment.index,
                        content_digest: input.attachment.sha256,
                      },
                    }
                  : {}),
              }
            : null,
          idempotencyHash: input.attachment
            ? attachmentKey(input.parentId!, input.recordIndex!, input.attachment.index)
            : null,
          parentId: input.parentId,
          recordIndex: input.recordIndex,
          expiresAt: input.expiresAt,
          createdAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (created) return { execution: execution(created), created: true };
      const same = input.attachment
        ? await executions.heldAttachment(
            input.parentId!,
            input.recordIndex!,
            input.attachment.index,
          )
        : await executions.opened(input.parentId!, input.recordIndex!);
      return { execution: same!, created: false };
    },
    async get(id, party) {
      const [row] = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.id, id),
            party
              ? or(
                  eq(runs.ownerUserId, party),
                  eq(runs.requesterUserId, party),
                  eq(runs.reviewerUserId, party),
                )
              : undefined,
          ),
        );
      return row ? execution(row) : null;
    },
    async latest(query) {
      const [row] = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.permissionId, query.permissionId),
            eq(runs.requesterUserId, query.holderId),
            eq(runs.clientId, query.clientId),
            eq(runs.capability, query.capability),
            eq(runs.fingerprint, query.fingerprint),
            isNull(runs.parentId),
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1);
      return row ? execution(row) : null;
    },
    async opened(parentId, recordIndex) {
      const [row] = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.parentId, parentId),
            eq(runs.recordIndex, recordIndex),
            isNull(runs.idempotencyHash),
          ),
        );
      return row ? execution(row) : null;
    },
    async heldAttachment(parentId, recordIndex, attachmentIndex) {
      const [row] = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.idempotencyHash, attachmentKey(parentId, recordIndex, attachmentIndex)),
          ),
        );
      return row ? execution(row) : null;
    },
    async recent(query) {
      const rows = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.requesterUserId, query.holderId),
            eq(runs.clientId, query.clientId),
            eq(runs.ownerUserId, query.ownerId),
            eq(runs.capability, query.capability),
            isNull(runs.parentId),
            gt(runs.expiresAt, query.at),
            // Released: at once, or once the holder approved it.
            eq(runs.status, 'succeeded'),
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(query.limit);
      return rows.map(execution);
    },
    async decide(id, reviewerId, approve, at) {
      const waiting = and(
        reads,
        eq(runs.id, id),
        eq(runs.reviewerUserId, reviewerId),
        eq(runs.status, 'pending_review'),
        gt(runs.expiresAt, at),
      );
      if (approve) {
        // The holder's yes on a read the owner checks after passes it on.
        const [passed] = await db
          .update(runs)
          .set({
            reviewerUserId: sql`${runs.ownerUserId}`,
            requestMeta: dialect.jsonDrop(runs.requestMeta, 'then_owner'),
          })
          .where(and(waiting, thenOwner))
          .returning();
        if (passed) return execution(passed);
      }
      const [row] = await db
        .update(runs)
        .set({ status: approve ? 'succeeded' : 'rejected', decidedAt: at })
        .where(approve ? and(waiting, not(thenOwner)) : waiting)
        .returning();
      return row ? execution(row) : null;
    },
    async held(reviewerId, at) {
      const rows = await db
        .select()
        .from(runs)
        .where(
          and(
            reads,
            eq(runs.reviewerUserId, reviewerId),
            eq(runs.status, 'pending_review'),
            gt(runs.expiresAt, at),
          ),
        )
        .orderBy(runs.createdAt, runs.id);
      return rows.map(execution);
    },
    async expireHeld(permissionId, connectionIds, at) {
      const held: Pick<Run, 'id' | 'resultRef'>[] = await db
        .select({ id: runs.id, resultRef: runs.resultRef })
        .from(runs)
        .where(and(reads, eq(runs.permissionId, permissionId), eq(runs.status, 'pending_review')));
      // Which accounts a read read is in what it kept, so they are filtered here.
      const ids = held
        .filter(
          (row) =>
            connectionIds === null ||
            ((row.resultRef as Omit<Kept, 'input'> | null)?.parts ?? []).some((part) =>
              connectionIds.includes(part.connectionId),
            ),
        )
        .map((row) => row.id);
      if (ids.length === 0) return;
      await db
        .update(runs)
        .set({ status: 'expired', requestMeta: null, resultRef: null, expiresAt: at })
        .where(and(reads, inArray(runs.id, ids), eq(runs.status, 'pending_review')));
    },
  };

  const uploadRows = schema.attachmentUploads;
  const uploadChunks = schema.attachmentUploadChunks;
  const uploadOf = (row: AttachmentUpload): AttachmentUpload => row;
  const attachmentUploads: AttachmentUploadStore = {
    async create(input, at) {
      const [row] = await db
        .insert(uploadRows)
        .values({ ...input, status: 'pending', createdAt: at })
        .returning();
      return uploadOf(row!);
    },
    async get(id) {
      const [row] = await db.select().from(uploadRows).where(eq(uploadRows.id, id));
      return row ? uploadOf(row) : null;
    },
    async listByAction(actionId) {
      const rows = await db
        .select()
        .from(uploadRows)
        .where(eq(uploadRows.actionId, actionId))
        .orderBy(asc(uploadRows.createdAt), asc(uploadRows.id));
      return rows.map(uploadOf);
    },
    async countOpen(ownerId, at) {
      const [row] = await db
        .select({
          n: count(),
          bytes: sql<number>`coalesce(sum(coalesce(${uploadRows.sizeBytes}, ${uploadRows.expectedBytes})), 0)`,
        })
        .from(uploadRows)
        .where(
          and(
            eq(uploadRows.ownerId, ownerId),
            inArray(uploadRows.status, ['pending', 'ready']),
            gt(uploadRows.expiresAt, at),
          ),
        );
      return { count: Number(row?.n ?? 0), bytes: Number(row?.bytes ?? 0) };
    },
    async markReady(id, uploaded, at) {
      const [row] = await db
        .update(uploadRows)
        .set({ status: 'ready', sizeBytes: uploaded.sizeBytes, sha256: uploaded.sha256 })
        .where(
          and(
            eq(uploadRows.id, id),
            eq(uploadRows.status, 'pending'),
            gt(uploadRows.expiresAt, at),
          ),
        )
        .returning();
      return row ? uploadOf(row) : null;
    },
    async attach(ids, actionId, expiresAt, at) {
      if (ids.length === 0) return true;
      const rows = await db
        .select()
        .from(uploadRows)
        .where(inArray(uploadRows.id, [...ids]));
      if (rows.length !== ids.length) return false;
      for (const row of rows) {
        if (row.status === 'attached') {
          if (row.actionId !== actionId) return false;
          continue;
        }
        if (row.status !== 'ready' || row.expiresAt <= at) return false;
      }
      const pendingBind = rows.filter((r) => r.status === 'ready').map((r) => r.id);
      if (pendingBind.length === 0) return true;
      const updated = await db
        .update(uploadRows)
        .set({ status: 'attached', actionId, expiresAt })
        .where(
          and(
            inArray(uploadRows.id, pendingBind),
            eq(uploadRows.status, 'ready'),
            gt(uploadRows.expiresAt, at),
          ),
        )
        .returning({ id: uploadRows.id });
      if (updated.length === pendingBind.length) return true;
      // Roll back partial bind if a concurrent caller raced on one of the uploads.
      if (updated.length > 0)
        await db
          .update(uploadRows)
          .set({ status: 'ready', actionId: null })
          .where(
            and(
              inArray(
                uploadRows.id,
                updated.map((u) => u.id),
              ),
              eq(uploadRows.actionId, actionId),
            ),
          );
      return false;
    },
    async putChunks(uploadId, chunks) {
      await db.delete(uploadChunks).where(eq(uploadChunks.uploadId, uploadId));
      for (let seq = 0; seq < chunks.length; seq++) {
        await db.insert(uploadChunks).values({ uploadId, seq, sealed: chunks[seq]! });
      }
    },
    async getChunks(uploadId) {
      const rows = await db
        .select({ sealed: uploadChunks.sealed })
        .from(uploadChunks)
        .where(eq(uploadChunks.uploadId, uploadId))
        .orderBy(asc(uploadChunks.seq));
      return rows.length > 0 ? rows.map((r) => r.sealed) : null;
    },
    async deleteChunks(uploadId) {
      await db.delete(uploadChunks).where(eq(uploadChunks.uploadId, uploadId));
    },
    async expiredIds(at, limit) {
      const rows = await db
        .select({ id: uploadRows.id })
        .from(uploadRows)
        .where(lte(uploadRows.expiresAt, at))
        .orderBy(asc(uploadRows.expiresAt), asc(uploadRows.id))
        .limit(limit);
      return rows.map((r) => r.id);
    },
    async remove(ids) {
      if (ids.length === 0) return;
      await db.delete(uploadRows).where(inArray(uploadRows.id, [...ids]));
    },
  };
  return { actions, actionWrites, executions, attachmentUploads };
}

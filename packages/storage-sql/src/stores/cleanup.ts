import {
  AGENT_KEY_IDLE_DAYS,
  RUNNING_LAPSE_MS,
  UNKNOWN_KEEP_MS,
  type CleanupStore,
} from '@embassys/storage';
import { type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  min,
  not,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { DAY_MS, livePermission, type StoreContext } from './context.ts';

export function createCleanupStore(
  { db, schema, dialect }: StoreContext,
  queues: {
    pushQueue: { nextDue(): Promise<Date | null> };
    mcpQueue: { nextDue(): Promise<Date | null> };
  },
): CleanupStore {
  const { pushQueue, mcpQueue } = queues;
  const grants = schema.permissions;
  const live = (at: Date) => livePermission(grants, at);
  const runs = schema.templateExecutions;
  const writes = eq(runs.effect, 'mutation');
  const waiting = or(
    eq(runs.status, 'pending_review'),
    and(writes, eq(runs.status, 'running'), isNull(runs.dispatchedAt)),
  );
  const reads = eq(runs.effect, 'read');
  const dropInput = dialect.jsonOrNull(dialect.jsonDrop(runs.requestMeta, 'sealed'));
  const uploadRows = schema.attachmentUploads;
  const asks = schema.deviceAsks;
  const notes = schema.notifications;
  const sends = schema.pushDeliveries;
  const subs = schema.mcpSubscriptions;
  const mcpSends = schema.mcpDeliveries;
  const qs = schema.agentQuestions;
  const cleanup: CleanupStore = {
    async nextDue() {
      const first = async (query: Promise<{ at: Date | null }[]>) => (await query)[0]?.at ?? null;
      const due = await Promise.all([
        pushQueue.nextDue(),
        mcpQueue.nextDue(),
        first(
          db
            .select({ at: min(grants.requestExpiresAt) })
            .from(grants)
            .where(eq(grants.status, 'pending')),
        ),
        first(
          db
            .select({ at: min(runs.expiresAt) })
            .from(runs)
            .where(waiting),
        ),
        // A write still running is taken for lost this long after it was sent (D244).
        first(
          db
            .select({ at: min(runs.dispatchedAt) })
            .from(runs)
            .where(and(writes, eq(runs.status, 'running'))),
        ).then((at) => at && new Date(at.getTime() + RUNNING_LAPSE_MS)),
        first(db.select({ at: min(uploadRows.expiresAt) }).from(uploadRows)),
      ]);
      const times = due.flatMap((at) => (at ? [at.getTime()] : []));
      return times.length > 0 ? new Date(Math.min(...times)) : null;
    },
    async sweep(at, limit) {
      // Each statement touches at most `limit` rows, picked by a subquery, so
      // a large backlog clears over several calls instead of one long lock.
      const some = (table: PgTable, key: PgColumn, where: SQL | undefined) =>
        and(where, inArray(key, db.select({ key }).from(table).where(where).limit(limit)));
      const remove = async (table: PgTable, key: PgColumn, where: SQL | undefined) =>
        (
          await db
            .delete(table)
            .where(some(table, key, where))
            .returning({ key })
        ).length;
      const lapsedRequest = and(eq(grants.status, 'pending'), lte(grants.requestExpiresAt, at));
      const lapsedHold = and(writes, waiting, lte(runs.expiresAt, at));
      const staleUnknown = and(
        writes,
        eq(runs.status, 'unknown'),
        sql`${runs.requestMeta} is not null`,
        lte(runs.dispatchedAt, new Date(at.getTime() - UNKNOWN_KEEP_MS)),
      );
      const { connectionAttempts, invites: inviteRows, usedNonces, rateLimits: limits } = schema;
      const clients = schema.oauthClient;
      // A permission still in force: approved, not ended, and not a once already used.
      const inForce = (permissionId: PgColumn) =>
        exists(
          db
            .select({ one: sql`1` })
            .from(grants)
            .where(
              and(
                eq(grants.id, permissionId),
                live(at),
                or(eq(grants.once, false), eq(grants.uses, 0)),
              ),
            ),
        );
      const copies = schema.accountCopies;
      const held = schema.heldAccountKeys;
      const agents = schema.agentKeys;
      const idle = lt(agents.updatedAt, new Date(at.getTime() - AGENT_KEY_IDLE_DAYS * DAY_MS));
      return {
        connectionAttempts: await remove(
          connectionAttempts,
          connectionAttempts.state,
          lt(connectionAttempts.expiresAt, at),
        ),
        invites: await remove(inviteRows, inviteRows.id, lt(inviteRows.expiresAt, at)),
        nonces: await remove(usedNonces, usedNonces.nonce, lt(usedNonces.expiresAt, at)),
        reservedUsernames: await remove(
          schema.reservedUsernames,
          schema.reservedUsernames.username,
          lt(schema.reservedUsernames.reservedUntil, at),
        ),
        rateLimits: await remove(
          limits,
          limits.key,
          sql`${limits.windowStart} + cast(${limits.windowSeconds} as bigint) * 1000 <= ${at.getTime()}`,
        ),
        requests: (
          await db
            .update(grants)
            .set({ status: 'expired' })
            .where(some(grants, grants.id, lapsedRequest))
            .returning({ id: grants.id })
        ).length,
        actions:
          (
            await db
              .update(runs)
              .set({ status: 'expired', requestMeta: dropInput })
              .where(some(runs, runs.id, lapsedHold))
              .returning({ id: runs.id })
          ).length +
          // An unknown write's input goes once nobody will ask its provider any more (D244).
          (
            await db
              .update(runs)
              .set({ requestMeta: dropInput })
              .where(some(runs, runs.id, staleUnknown))
              .returning({ id: runs.id })
          ).length,
        // An expired read keeps its row, without its inputs and IDs.
        executions:
          (await remove(
            runs,
            runs.id,
            and(reads, isNull(runs.permissionId), lte(runs.expiresAt, at)),
          )) +
          (
            await db
              .update(runs)
              .set({ requestMeta: null, resultRef: null })
              .where(
                some(runs, runs.id, and(reads, isNotNull(runs.resultRef), lte(runs.expiresAt, at))),
              )
              .returning({ id: runs.id })
          ).length,
        deviceAsks: await remove(asks, asks.id, lt(asks.expiresAt, at)),
        // Notifications go after 90 days, and a cleared reconnect a day on, so losing the
        // same account's sign-in again is news again.
        notifications: await remove(
          notes,
          notes.id,
          or(
            lt(notes.createdAt, new Date(at.getTime() - 90 * DAY_MS)),
            and(
              eq(notes.kind, 'connection_needs_reauth'),
              lt(notes.clearedAt, new Date(at.getTime() - DAY_MS)),
            ),
          ),
        ),
        pushDeliveries: await remove(
          sends,
          sends.id,
          lt(sends.finishedAt, new Date(at.getTime() - 7 * DAY_MS)),
        ),
        // A subscription goes a week after it ends, with its secret and queue.
        mcpSubscriptions: await remove(
          subs,
          subs.id,
          or(
            lt(subs.expiresAt, new Date(at.getTime() - 7 * DAY_MS)),
            lt(subs.stoppedAt, new Date(at.getTime() - 7 * DAY_MS)),
          ),
        ),
        mcpDeliveries: await remove(
          mcpSends,
          mcpSends.id,
          lt(mcpSends.finishedAt, new Date(at.getTime() - 7 * DAY_MS)),
        ),
        // A question goes a week after it lapsed, or after it was denied or
        // could not be sent, with its answers (D259).
        questions: await remove(
          qs,
          qs.id,
          or(
            lt(qs.expiresAt, new Date(at.getTime() - 7 * DAY_MS)),
            and(
              inArray(qs.status, ['denied', 'undeliverable']),
              lt(qs.decidedAt, new Date(at.getTime() - 7 * DAY_MS)),
            ),
          ),
        ),
        sessions: await remove(schema.session, schema.session.id, lt(schema.session.expiresAt, at)),
        verifications: await remove(
          schema.verification,
          schema.verification.id,
          lt(schema.verification.expiresAt, at),
        ),
        accessTokens: await remove(
          schema.oauthAccessToken,
          schema.oauthAccessToken.id,
          lt(schema.oauthAccessToken.expiresAt, at),
        ),
        refreshTokens: await remove(
          schema.oauthRefreshToken,
          schema.oauthRefreshToken.id,
          lt(schema.oauthRefreshToken.expiresAt, at),
        ),
        clientAssertions: await remove(
          schema.oauthClientAssertion,
          schema.oauthClientAssertion.id,
          lt(schema.oauthClientAssertion.expiresAt, at),
        ),
        // Anyone can register an assistant or have its metadata document
        // stored: one nobody let in and that holds no token goes a day on (D132).
        assistants: await remove(
          clients,
          clients.id,
          and(
            isNull(clients.userId),
            lt(clients.createdAt, new Date(at.getTime() - DAY_MS)),
            ...[schema.oauthConsent, schema.oauthAccessToken, schema.oauthRefreshToken].map(
              (table) =>
                not(
                  exists(
                    db
                      .select({ one: sql`1` })
                      .from(table)
                      .where(eq(table.clientId, clients.clientId)),
                  ),
                ),
            ),
          ),
        ),
        // What a permission gave goes once it ended, however it ended (D203).
        accountCopies:
          (await remove(
            copies,
            copies.permissionId,
            and(isNotNull(copies.permissionId), not(inForce(copies.permissionId))),
          )) + (await remove(held, held.permissionId, not(inForce(held.permissionId)))),
        // A key unused past the longest refresh token is in no token now, so
        // what was locked to it can never open again.
        agentKeys: await (async () => {
          // The same keys for both, picked in order: their copies, then them.
          const stale = () =>
            db.select({ id: agents.id }).from(agents).where(idle).orderBy(agents.id).limit(limit);
          await db.delete(copies).where(inArray(copies.agentKeyId, stale()));
          return (
            await db.delete(agents).where(inArray(agents.id, stale())).returning({ id: agents.id })
          ).length;
        })(),
        uploads: await remove(uploadRows, uploadRows.id, lte(uploadRows.expiresAt, at)),
      };
    },
  };
  return cleanup;
}

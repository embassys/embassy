import {
  checkPermissionTerms,
  type AssistantState,
  type AtomicWriteName,
  type AtomicWrites,
  type Id,
  type Permission,
  type PermissionStore,
} from '@embassys/storage';
import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  not,
  or,
  sql,
  type Column,
  type SQL,
} from 'drizzle-orm';
import { runWrite, sqlWrite, type SqlWrite, type SqlWrites } from '../atomic.ts';
import { type SqlDatabase } from '../database.ts';
import { permission, type PermissionRow, type StoreContext } from './context.ts';

export function createPermissionStore({ db, schema, dialect }: StoreContext) {
  const { together } = dialect;
  const {
    permissions: grants,
    permissionAssistants,
    ownAccess: ownRows,
    sharedAccess: sharedRows,
    toolDefaults,
    agentTools,
  } = schema;
  const assistantColumns = {
    permissionId: permissionAssistants.permissionId,
    clientId: permissionAssistants.clientId,
    state: permissionAssistants.state,
    connectionIds: permissionAssistants.connectionIds,
    updatedAt: permissionAssistants.updatedAt,
  };
  const live = (at: Date) =>
    and(eq(grants.status, 'approved'), or(isNull(grants.validUntil), gt(grants.validUntil, at)));
  /** One permission row from an `update … returning`, or null when none changed. */
  const changedRow = (results: unknown[]) => {
    const [row] = (results[0] as PermissionRow[] | undefined) ?? [];
    return row ? permission(row) : null;
  };
  /** A change to one permission, which answers null when it changed nothing; `asks` is false when it cannot change one. */
  const onePermission = (
    name: AtomicWriteName,
    args: readonly unknown[],
    asks: boolean,
    statement: (d: SqlDatabase) => PromiseLike<unknown>,
  ): SqlWrite<Permission | null> =>
    sqlWrite(name, args, {
      statements: (d) => (asks ? [statement(d)] : null),
      read: changedRow,
      guard: true,
    });
  const permissionWrites: SqlWrites<AtomicWrites['permissions']> = {
    approve: (...args) => {
      const [id, ownerId, decision, at] = args;
      return onePermission('permissions.approve', args, true, (d) =>
        d
          .update(grants)
          .set({
            ...decision,
            ...(decision.terms ? { terms: checkPermissionTerms(decision.terms) } : {}),
            status: 'approved',
            decidedAt: at,
          })
          .where(
            and(
              eq(grants.id, id),
              eq(grants.ownerId, ownerId),
              eq(grants.status, 'pending'),
              gt(grants.requestExpiresAt, at),
            ),
          )
          .returning(),
      );
    },
    deny: (...args) => {
      const [id, ownerId, at, note] = args;
      return onePermission('permissions.deny', args, true, (d) =>
        d
          .update(grants)
          .set({ status: 'denied', decidedAt: at, decisionNote: note ?? null })
          .where(and(eq(grants.id, id), eq(grants.ownerId, ownerId), eq(grants.status, 'pending')))
          .returning(),
      );
    },
    withdraw: (...args) => {
      const [id, holderId, at] = args;
      return onePermission('permissions.withdraw', args, true, (d) =>
        d
          .update(grants)
          .set({ status: 'withdrawn', endedAt: at, endedBy: holderId })
          .where(
            and(eq(grants.id, id), eq(grants.holderId, holderId), eq(grants.status, 'pending')),
          )
          .returning(),
      );
    },
    revoke: (...args) => {
      const [id, userId, at, reason] = args;
      return onePermission('permissions.revoke', args, true, (d) =>
        d
          .update(grants)
          .set({ status: 'revoked', endedAt: at, endedBy: userId, revokeReason: reason ?? null })
          .where(
            and(
              eq(grants.id, id),
              or(eq(grants.ownerId, userId), eq(grants.holderId, userId)),
              live(at),
            ),
          )
          .returning(),
      );
    },
    dropConnection: (...args) => {
      const [ownerId, connectionId, capabilities, at] = args;
      const named = and(
        eq(grants.ownerId, ownerId),
        inArray(grants.capability, capabilities),
        live(at),
        dialect.listHas(grants.connectionIds, connectionId),
      );
      const ids = (rows: unknown) =>
        ((rows as { id: Id<'permission'> }[] | undefined) ?? []).map((r) => r.id);
      return sqlWrite('permissions.dropConnection', args, {
        // Both as one: narrow first, so what is left naming it covers nothing else.
        statements: (d) =>
          capabilities.length
            ? [
                d
                  .update(grants)
                  .set({ connectionIds: dialect.listWithout(grants.connectionIds, connectionId) })
                  .where(and(named, sql`${dialect.listLength(grants.connectionIds)} > 1`))
                  .returning({ id: grants.id }),
                d
                  .update(grants)
                  .set({
                    status: 'revoked',
                    endedAt: at,
                    endedBy: null,
                    revokeReason: 'account_removed',
                  })
                  .where(and(named, sql`${dialect.listLength(grants.connectionIds)} = 1`))
                  .returning({ id: grants.id }),
              ]
            : null,
        read: ([narrowed, revoked]) => ({ narrowed: ids(narrowed), revoked: ids(revoked) }),
      });
    },
    setConnections: (...args) => {
      const [id, ownerId, connectionIds, at] = args;
      return onePermission('permissions.setConnections', args, true, (d) =>
        d
          .update(grants)
          .set({ connectionIds: [...new Set(connectionIds)] })
          .where(and(eq(grants.id, id), eq(grants.ownerId, ownerId), live(at)))
          .returning(),
      );
    },
    endSooner: (...args) => {
      const [id, ownerId, validUntil, at] = args;
      // An end that is not after now changes nothing.
      return onePermission('permissions.endSooner', args, validUntil > at, (d) =>
        d
          .update(grants)
          .set({ validUntil })
          .where(
            and(
              eq(grants.id, id),
              eq(grants.ownerId, ownerId),
              live(at),
              or(isNull(grants.validUntil), gt(grants.validUntil, validUntil)),
            ),
          )
          .returning(),
      );
    },
    checkEach: (...args) => {
      const [id, ownerId, at] = args;
      return onePermission('permissions.checkEach', args, true, (d) =>
        d
          .update(grants)
          .set({ terms: dialect.jsonSet(grants.terms, 'before_release', true) })
          .where(
            and(
              eq(grants.id, id),
              eq(grants.ownerId, ownerId),
              live(at),
              not(dialect.jsonFlag(grants.terms, 'before_release')),
            ),
          )
          .returning(),
      );
    },
    shareFewer: (...args) => {
      const [id, ownerId, returnedFields, at] = args;
      return onePermission('permissions.shareFewer', args, true, (d) =>
        d
          .update(grants)
          .set({ terms: dialect.jsonSet(grants.terms, 'returned_fields', returnedFields) })
          .where(and(eq(grants.id, id), eq(grants.ownerId, ownerId), live(at)))
          .returning(),
      );
    },
  };
  const permissions: PermissionStore = {
    async request(input, at) {
      // A lapsed request no longer blocks a new one for the same thing.
      await db
        .update(grants)
        .set({ status: 'expired' })
        .where(
          and(
            eq(grants.status, 'pending'),
            eq(grants.holderId, input.holderId),
            eq(grants.ownerId, input.ownerId),
            eq(grants.capability, input.capability),
            eq(grants.termsKey, input.termsKey),
            lte(grants.requestExpiresAt, at),
          ),
        );
      const [created] = await db
        .insert(grants)
        .values({
          ...input,
          terms: checkPermissionTerms(input.terms),
          status: 'pending',
          createdAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (created) return { permission: permission(created), created: true };
      const [waiting] = await db
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.status, 'pending'),
            eq(grants.holderId, input.holderId),
            eq(grants.ownerId, input.ownerId),
            eq(grants.capability, input.capability),
            eq(grants.termsKey, input.termsKey),
          ),
        );
      return { permission: permission(waiting!), created: false };
    },
    async get(id, party) {
      const [row] = await db
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.id, id),
            party ? or(eq(grants.ownerId, party), eq(grants.holderId, party)) : undefined,
          ),
        );
      return row ? permission(row) : null;
    },
    async live(query, at) {
      const rows = await db
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.ownerId, query.ownerId),
            eq(grants.holderId, query.holderId),
            eq(grants.capability, query.capability),
            live(at),
          ),
        )
        .orderBy(grants.createdAt, grants.id);
      return rows.map(permission);
    },
    async approvedSince(query, since) {
      const rows = await db
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.ownerId, query.ownerId),
            eq(grants.holderId, query.holderId),
            eq(grants.capability, query.capability),
            eq(grants.status, 'approved'),
            eq(grants.termsKey, query.termsKey),
            eq(grants.requestedBy, query.requestedBy),
            gte(grants.decidedAt, since),
          ),
        )
        .orderBy(desc(grants.decidedAt), desc(grants.id))
        .limit(20);
      return rows.map(permission);
    },
    async pendingCount(holderId, at) {
      const [row] = await db
        .select({ n: count() })
        .from(grants)
        .where(
          and(
            eq(grants.holderId, holderId),
            eq(grants.status, 'pending'),
            gt(grants.requestExpiresAt, at),
          ),
        );
      return Number(row?.n ?? 0);
    },
    async list(query) {
      const rows = await db
        .select()
        .from(grants)
        .where(
          'ownerId' in query
            ? eq(grants.ownerId, query.ownerId)
            : eq(grants.holderId, query.holderId),
        )
        .orderBy(desc(grants.createdAt), desc(grants.id));
      return rows.map(permission);
    },
    async lapse({ ownerId, holderId }, at) {
      // Lapsed now, as the sweep stores one nobody answered in time.
      const rows = await db
        .update(grants)
        .set({ status: 'expired', requestExpiresAt: at })
        .where(
          and(
            eq(grants.status, 'pending'),
            eq(grants.ownerId, ownerId),
            holderId ? eq(grants.holderId, holderId) : undefined,
          ),
        )
        .returning();
      return rows.map(permission);
    },
    approve: (...args) => runWrite(db, together, permissionWrites.approve(...args)),
    deny: (...args) => runWrite(db, together, permissionWrites.deny(...args)),
    withdraw: (...args) => runWrite(db, together, permissionWrites.withdraw(...args)),
    revoke: (...args) => runWrite(db, together, permissionWrites.revoke(...args)),
    async use(id, at) {
      const [row] = await db
        .update(grants)
        .set({ uses: sql`${grants.uses} + 1`, lastUsedAt: at })
        .where(and(eq(grants.id, id), live(at), or(eq(grants.once, false), eq(grants.uses, 0))))
        .returning();
      return row ? permission(row) : null;
    },
    dropConnection: (...args) => runWrite(db, together, permissionWrites.dropConnection(...args)),
    setConnections: (...args) => runWrite(db, together, permissionWrites.setConnections(...args)),
    endSooner: (...args) => runWrite(db, together, permissionWrites.endSooner(...args)),
    checkEach: (...args) => runWrite(db, together, permissionWrites.checkEach(...args)),
    shareFewer: (...args) => runWrite(db, together, permissionWrites.shareFewer(...args)),
    async setAssistant(permissionId, clientId, state, connectionIds, at, holderId) {
      // Only on a permission they hold, when the holder is named.
      if (holderId) {
        const [held] = await db
          .select({ id: grants.id })
          .from(grants)
          .where(and(eq(grants.id, permissionId), eq(grants.holderId, holderId)));
        if (!held) return false;
      }
      if (state === 'allowed' && !connectionIds?.length) {
        await db
          .delete(permissionAssistants)
          .where(
            and(
              eq(permissionAssistants.permissionId, permissionId),
              eq(permissionAssistants.clientId, clientId),
            ),
          );
        return true;
      }
      const accounts = state === 'allowed' ? [...new Set(connectionIds)] : null;
      await db
        .insert(permissionAssistants)
        .values({ permissionId, clientId, state, connectionIds: accounts, updatedAt: at })
        .onConflictDoUpdate({
          target: [permissionAssistants.permissionId, permissionAssistants.clientId],
          set: { state, connectionIds: accounts, updatedAt: at },
        });
      return true;
    },
    async assistants(ids, holderId) {
      if (!ids.length) return [];
      return db
        .select(assistantColumns)
        .from(permissionAssistants)
        .where(
          and(
            inArray(permissionAssistants.permissionId, ids),
            holderId
              ? inArray(
                  permissionAssistants.permissionId,
                  db
                    .select({ id: grants.id })
                    .from(grants)
                    .where(and(inArray(grants.id, ids), eq(grants.holderId, holderId))),
                )
              : undefined,
          ),
        );
    },
    async ownAccess(userId, clientId) {
      return db
        .select()
        .from(ownRows)
        .where(
          and(eq(ownRows.userId, userId), clientId ? eq(ownRows.clientId, clientId) : undefined),
        )
        .orderBy(ownRows.clientId, ownRows.connectionId, ownRows.kind);
    },
    async setOwnAccess(key, state, at) {
      if (state === 'allowed') {
        await db
          .delete(ownRows)
          .where(
            and(
              eq(ownRows.userId, key.userId),
              eq(ownRows.clientId, key.clientId),
              eq(ownRows.connectionId, key.connectionId),
              eq(ownRows.kind, key.kind),
            ),
          );
        return;
      }
      await db
        .insert(ownRows)
        .values({ ...key, state, updatedAt: at })
        .onConflictDoUpdate({
          target: [ownRows.userId, ownRows.clientId, ownRows.connectionId, ownRows.kind],
          set: { state, updatedAt: at },
        });
    },
    async sharedAccess(userId, clientId) {
      return db
        .select()
        .from(sharedRows)
        .where(
          and(
            eq(sharedRows.userId, userId),
            clientId ? eq(sharedRows.clientId, clientId) : undefined,
          ),
        )
        .orderBy(sharedRows.clientId, sharedRows.ownerId, sharedRows.kind);
    },
    async setSharedAccess(key, state, at) {
      if (state === 'allowed') {
        await db
          .delete(sharedRows)
          .where(
            and(
              eq(sharedRows.userId, key.userId),
              eq(sharedRows.clientId, key.clientId),
              eq(sharedRows.ownerId, key.ownerId),
              eq(sharedRows.kind, key.kind),
            ),
          );
        return;
      }
      await db
        .insert(sharedRows)
        .values({ ...key, state, updatedAt: at })
        .onConflictDoUpdate({
          target: [sharedRows.userId, sharedRows.clientId, sharedRows.ownerId, sharedRows.kind],
          set: { state, updatedAt: at },
        });
    },
    async toolSettings(userId, clientId) {
      const [all, own] = await Promise.all([
        db
          .select()
          .from(toolDefaults)
          .where(eq(toolDefaults.userId, userId))
          .orderBy(toolDefaults.connectionId, toolDefaults.tool),
        db
          .select()
          .from(agentTools)
          .where(
            and(
              eq(agentTools.userId, userId),
              clientId ? eq(agentTools.clientId, clientId) : undefined,
            ),
          )
          .orderBy(agentTools.clientId, agentTools.connectionId, agentTools.tool),
      ]);
      return [...all.map((row) => ({ ...row, clientId: null })), ...own];
    },
    async setToolSetting(key, state, at) {
      const { userId, clientId, connectionId, tool } = key;
      if (clientId === null) {
        if (state === null)
          await db
            .delete(toolDefaults)
            .where(
              and(
                eq(toolDefaults.userId, userId),
                eq(toolDefaults.connectionId, connectionId),
                eq(toolDefaults.tool, tool),
              ),
            );
        else
          await db
            .insert(toolDefaults)
            .values({ userId, connectionId, tool, state, updatedAt: at })
            .onConflictDoUpdate({
              target: [toolDefaults.userId, toolDefaults.connectionId, toolDefaults.tool],
              set: { state, updatedAt: at },
            });
        return;
      }
      if (state === null)
        await db
          .delete(agentTools)
          .where(
            and(
              eq(agentTools.userId, userId),
              eq(agentTools.clientId, clientId),
              eq(agentTools.connectionId, connectionId),
              eq(agentTools.tool, tool),
            ),
          );
      else
        await db
          .insert(agentTools)
          .values({ userId, clientId, connectionId, tool, state, updatedAt: at })
          .onConflictDoUpdate({
            target: [
              agentTools.userId,
              agentTools.clientId,
              agentTools.connectionId,
              agentTools.tool,
            ],
            set: { state, updatedAt: at },
          });
    },
    async toolsToCarry() {
      const people = schema.user;
      const [own, asking, mine] = await Promise.all([
        db.select().from(ownRows),
        db.select({ id: people.id }).from(people).where(eq(people.requireOwnAgentApproval, true)),
        db.select().from(grants).where(eq(grants.ownerId, grants.holderId)),
      ]);
      return {
        own,
        asking: asking.map((row) => row.id as Id<'user'>),
        ownPermissions: mine.map(permission),
      };
    },
    async carryTools(rows, at) {
      if (!rows.length) return;
      const statements = (d: SqlDatabase) =>
        rows.map(({ userId, clientId, connectionId, tool, state }) =>
          clientId === null
            ? d
                .insert(toolDefaults)
                .values({ userId, connectionId, tool, state, updatedAt: at })
                .onConflictDoNothing()
            : d
                .insert(agentTools)
                .values({ userId, clientId, connectionId, tool, state, updatedAt: at })
                .onConflictDoNothing(),
        );
      // Not one of `Storage.atomic`'s writes: run as one only here.
      await together(db, [
        sqlWrite<null>('permissions.carryTools' as AtomicWriteName, [], {
          statements,
          read: () => null,
        }),
      ]);
    },
    async limitsToCarry() {
      const rows = await db
        .select({ limit: assistantColumns, permission: grants })
        .from(permissionAssistants)
        .innerJoin(grants, eq(grants.id, permissionAssistants.permissionId))
        .where(isNull(permissionAssistants.carriedAt));
      return rows.map((row) => ({ permission: permission(row.permission), limit: row.limit }));
    },
    async carryLimits({ own, shared }, carried, at) {
      if (!own.length && !shared.length && !carried.length) return;
      // Blocked over Ask me: a setting already there is never loosened.
      const merged = (state: Column) =>
        sql`case when ${state} = 'blocked' or excluded.state = 'blocked' then 'blocked' else 'ask' end` as SQL<
          Exclude<AssistantState, 'allowed'>
        >;
      const statements = (d: SqlDatabase) => [
        ...own.map((row) =>
          d
            .insert(ownRows)
            .values({ ...row, updatedAt: at })
            .onConflictDoUpdate({
              target: [ownRows.userId, ownRows.clientId, ownRows.connectionId, ownRows.kind],
              set: { state: merged(ownRows.state), updatedAt: at },
            }),
        ),
        ...shared.map((row) =>
          d
            .insert(sharedRows)
            .values({ ...row, updatedAt: at })
            .onConflictDoUpdate({
              target: [sharedRows.userId, sharedRows.clientId, sharedRows.ownerId, sharedRows.kind],
              set: { state: merged(sharedRows.state), updatedAt: at },
            }),
        ),
        ...carried.map((c) =>
          d
            .update(permissionAssistants)
            .set({ carriedAt: at })
            .where(
              and(
                eq(permissionAssistants.permissionId, c.permissionId),
                eq(permissionAssistants.clientId, c.clientId),
              ),
            ),
        ),
      ];
      // Not one of `Storage.atomic`'s writes: run as one only here.
      await together(db, [
        sqlWrite<null>('permissions.carryLimits' as AtomicWriteName, [], {
          statements,
          read: () => null,
        }),
      ]);
    },
    async addConnection(id, ownerId, connectionId, at) {
      const [row] = await db
        .update(grants)
        .set({ connectionIds: dialect.listAppend(grants.connectionIds, connectionId) })
        .where(
          and(
            eq(grants.id, id),
            eq(grants.ownerId, ownerId),
            live(at),
            not(dialect.listHas(grants.connectionIds, connectionId)),
          ),
        )
        .returning();
      return row ? permission(row) : null;
    },
  };

  // Reads and writes share `template_executions`; `actions` and
  return { permissions, permissionWrites };
}

import type {
  AccountRecord,
  ConnectionProduct,
  Consent,
  AccountStore,
  AuthDatabase,
  Action,
  ActionStatus,
  ActionStore,
  AccessLogEntry,
  AccessLogStore,
  AccessUse,
  AuditStore,
  AttachmentUpload,
  AttachmentUploadStore,
  EventOutboxStore,
  OutboxRow,
  NewAuditEvent,
  CleanupStore,
  ContactPreference,
  BlockStore,
  ContactPreferenceStore,
  Execution,
  ExecutionReview,
  ExecutionStore,
  Kept,
  ConnectionStore,
  InviteStore,
  PeerKeyStore,
  NonceStore,
  AssistantState,
  AutoDecision,
  RemoteAssistant,
  RemoteAssistantStore,
  AgentKey,
  AgentKeyStore,
  DeviceKind,
  KeyStore,
  AssistantCredentialStore,
  PushDevice,
  PushDeviceStore,
  DeviceAsk,
  DeviceAskStore,
  NicknameStore,
  Notification,
  NotificationStore,
  PushDeliveryStore,
  McpDeliveryStore,
  McpSubscriptionStore,
  AgentQuestionStore,
  QuestionStatus,
  ReservedUsernameStore,
  Permission,
  PermissionStore,
  ProductKey,
  RateBucket,
  RateCount,
  RateLimitStore,
  SettingsStore,
  ShareLink,
  ShareLinkStore,
  Storage,
  AccountCopy,
  AtomicWriteName,
  Id,
  IdKind,
  AtomicWrites,
} from '@embassys/storage';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  max,
  min,
  ne,
  not,
  notInArray,
  or,
  sql,
  type Column,
  type SQL,
} from 'drizzle-orm';
import {
  AGENT_KEY_IDLE_DAYS,
  RUNNING_LAPSE_MS,
  UNKNOWN_KEEP_MS,
  checkPermissionTerms,
  parsePermissionTerms,
  productWindow,
  storageOf,
} from '@embassys/storage';
import { isSqlWrite, runWrite, sqlWrite, type SqlWrite, type SqlWrites } from './atomic.ts';
import type { SqlDatabase, SqlSchema } from './database.ts';
import type { SqlDialect } from './dialect.ts';
import { uuidv7 } from './ids.ts';
import { leaseQueue } from './lease-queue.ts';

export interface SqlStorageOptions {
  /**
   * The clock for every time the storage writes or compares on its own (when
   * a row was made or changed, nonce and username expiry); injectable for
   * tests. Operations given a time use that one.
   */
  now?: () => Date;
}

/** Rate-limit counters older than this have ended; no window is longer. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** A row of `template_executions`, where reads and writes are kept. */
type Run = SqlSchema['templateExecutions']['$inferSelect'];

/** Oldest sent first: an `update … returning` keeps no order of its own. */
const byDispatch = (a: Action, b: Action) =>
  (a.dispatchedAt?.getTime() ?? 0) - (b.dispatchedAt?.getTime() ?? 0) || a.id.localeCompare(b.id);

/**
 * True when `column`, which holds IDs of one kind, holds `id`, which may be of
 * another (and then matches nothing): `eq` takes only the column's own kind.
 * The same SQL as `eq`, whose text and UUID columns pass the value as it is.
 */
const holds = (column: Column, id: Id<IdKind>): SQL => sql`${column} = ${id}`;

/** A row of `permissions`. */
type PermissionRow = SqlSchema['permissions']['$inferSelect'];

/** A permission as the interface has it: its terms parsed, once, here. */
const permission = (row: PermissionRow): Permission => ({
  ...row,
  terms: parsePermissionTerms(row.terms),
});

/** A row of `connection_products`. */
type ProductRow = SqlSchema['connectionProducts']['$inferSelect'];

/** A kind of data on a connection as the interface has it: its window read, once, here. */
const productOf = (row: ProductRow): ConnectionProduct => ({
  ...row,
  searchWindow: productWindow(row.searchWindow),
});

function remoteAssistantOf(row: RemoteAssistant): RemoteAssistant {
  return {
    id: row.id,
    userId: row.userId,
    remoteId: row.remoteId,
    name: row.name,
    createdAt: row.createdAt,
  };
}

/**
 * `Storage` on a SQL database through Drizzle: `db` over `schema`, in
 * `dialect`. The caller owns the database client and its lifetime.
 *
 * Every operation is one statement, a few that need no transaction, or a
 * few run as one through the dialect (`together`: a batch on D1, which has no
 * interactive transactions, a transaction on Postgres); see `@embassys/storage`
 * and `./atomic.ts`.
 */
export function createSqlStorage(
  db: SqlDatabase,
  schema: SqlSchema,
  dialect: SqlDialect,
  options: SqlStorageOptions = {},
): Storage {
  const { together } = dialect;
  const now = options.now ?? (() => new Date());
  const { connections: table, connectionAttempts: attempts } = schema;
  /** A connection's columns but its tokens, which only `secrets` reads (D117). */
  const connectionColumns = {
    id: table.id,
    ownerId: table.ownerId,
    connector: table.connector,
    subject: table.subject,
    label: table.label,
    scopes: table.scopes,
    expiresAt: table.expiresAt,
    status: table.status,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };

  const { connectionProducts: products } = schema;
  /** One kind on a connection, only when the connection is the owner's. */
  const ownedProduct = (key: ProductKey) =>
    and(
      eq(products.kind, key.kind),
      eq(products.connectionId, key.connectionId),
      inArray(
        products.connectionId,
        db
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.id, key.connectionId), eq(table.ownerId, key.ownerId))),
      ),
    );
  const connections: ConnectionStore = {
    async addAttempt(attempt, at) {
      await db.delete(attempts).where(lt(attempts.expiresAt, at));
      await db.insert(attempts).values(attempt);
    },

    async takeAttempt({ state, ownerId, connector }) {
      const [row] = await db
        .delete(attempts)
        .where(
          and(
            eq(attempts.state, state),
            eq(attempts.ownerId, ownerId),
            eq(attempts.connector, connector),
          ),
        )
        .returning();
      return row ?? null;
    },

    async save(input) {
      const at = now();
      const [row] = await db
        .insert(table)
        .values({ ...input, status: 'active', createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: [table.ownerId, table.connector, table.subject],
          set: {
            label: input.label,
            scopes: input.scopes,
            accessToken: input.accessToken,
            expiresAt: input.expiresAt,
            status: 'active',
            updatedAt: at,
            ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
          },
        })
        .returning(connectionColumns);
      return row!;
    },

    async get(id, ownerId) {
      const [row] = await db
        .select(connectionColumns)
        .from(table)
        .where(and(eq(table.id, id), ownerId ? eq(table.ownerId, ownerId) : undefined));
      return row ?? null;
    },

    async secrets(id) {
      const [row] = await db
        .select({ accessToken: table.accessToken, refreshToken: table.refreshToken })
        .from(table)
        .where(eq(table.id, id));
      return row ?? null;
    },

    async list(ownerId, filter = {}) {
      const rows = await db
        .select(connectionColumns)
        .from(table)
        .where(
          and(
            eq(table.ownerId, ownerId),
            filter.status ? eq(table.status, filter.status) : undefined,
          ),
        )
        .orderBy(table.createdAt, table.id);
      return rows;
    },

    async remove(ownerId, id) {
      const [row] = await db
        .delete(table)
        .where(and(eq(table.id, id), eq(table.ownerId, ownerId)))
        .returning(connectionColumns);
      return row ?? null;
    },

    async updateTokens(id, update, expect) {
      const written = await db
        .update(table)
        .set({
          accessToken: update.accessToken,
          expiresAt: update.expiresAt,
          ...(update.refreshToken ? { refreshToken: update.refreshToken } : {}),
          ...(update.scopes?.length ? { scopes: update.scopes } : {}),
          updatedAt: now(),
        })
        .where(
          expect
            ? and(eq(table.id, id), eq(table.accessToken, expect.accessToken))
            : eq(table.id, id),
        )
        .returning({ id: table.id });
      return written.length > 0;
    },

    async leaseRefresh(id, holder, until, at) {
      const taken = await db
        .update(table)
        .set({ refreshHolder: holder, refreshUntil: until })
        .where(
          and(
            eq(table.id, id),
            or(
              isNull(table.refreshUntil),
              lt(table.refreshUntil, at),
              eq(table.refreshHolder, holder),
            ),
          ),
        )
        .returning({ id: table.id });
      return taken.length > 0;
    },

    async releaseRefresh(id, holder) {
      await db
        .update(table)
        .set({ refreshHolder: null, refreshUntil: null })
        .where(and(eq(table.id, id), eq(table.refreshHolder, holder)));
    },

    async setStatus(id, status) {
      await db.update(table).set({ status, updatedAt: now() }).where(eq(table.id, id));
    },
    async products(ownerId) {
      const rows = await db
        .select({ product: products })
        .from(products)
        .innerJoin(table, eq(table.id, products.connectionId))
        .where(eq(table.ownerId, ownerId))
        .orderBy(products.createdAt, products.connectionId, products.kind);
      return rows.map((row) => productOf(row.product));
    },
    async addProducts(connectionId, kinds, at) {
      if (!kinds.length) return;
      await db
        .insert(products)
        .values(kinds.map((kind) => ({ connectionId, kind, createdAt: at })))
        .onConflictDoUpdate({
          target: [products.connectionId, products.kind],
          set: { status: 'connected', disconnectedAt: null },
        });
    },
    async updateProduct(key, change, at) {
      const set = {
        ...(change.status
          ? {
              status: change.status,
              disconnectedAt: change.status === 'disconnected' ? at : null,
            }
          : {}),
        ...(change.visibleOnProfile === undefined
          ? {}
          : { visibleOnProfile: change.visibleOnProfile }),
        ...(change.searchWindow === undefined
          ? {}
          : { searchWindow: productWindow(change.searchWindow) as Record<string, unknown> | null }),
      };
      if (!Object.keys(set).length) {
        const [row] = await db.select().from(products).where(ownedProduct(key));
        return row ? productOf(row) : null;
      }
      const [row] = await db.update(products).set(set).where(ownedProduct(key)).returning();
      return row ? productOf(row) : null;
    },
    async removeProduct(key) {
      const [row] = await db.delete(products).where(ownedProduct(key)).returning();
      return row ? productOf(row) : null;
    },
  };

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

  const nonces: NonceStore = {
    async remember(keyid, nonce, ttlSeconds) {
      const at = now();
      await db.delete(schema.usedNonces).where(lt(schema.usedNonces.expiresAt, at));
      const inserted = await db
        .insert(schema.usedNonces)
        .values({ tenant: keyid, nonce, expiresAt: new Date(at.getTime() + ttlSeconds * 1000) })
        .onConflictDoNothing()
        .returning({ nonce: schema.usedNonces.nonce });
      return inserted.length === 1;
    },
  };

  const reservedUsernames: ReservedUsernameStore = {
    async reserve(username, until) {
      await db
        .delete(schema.reservedUsernames)
        .where(lt(schema.reservedUsernames.reservedUntil, now()));
      await db
        .insert(schema.reservedUsernames)
        .values({ username, reservedUntil: until })
        .onConflictDoUpdate({
          target: schema.reservedUsernames.username,
          set: {
            reservedUntil: dialect.greatest(
              schema.reservedUsernames.reservedUntil,
              sql`excluded.reserved_until`,
            ),
          },
        });
    },
    async isReserved(username) {
      const [row] = await db
        .select({ username: schema.reservedUsernames.username })
        .from(schema.reservedUsernames)
        .where(
          and(
            eq(schema.reservedUsernames.username, username),
            gt(schema.reservedUsernames.reservedUntil, now()),
          ),
        );
      return row !== undefined;
    },
  };

  const remoteAssistants: RemoteAssistantStore = {
    async ensure(userId, remoteId, name) {
      const at = now();
      const [row] = await db
        .insert(schema.remoteAssistants)
        .values({ userId, remoteId, name, createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: [schema.remoteAssistants.userId, schema.remoteAssistants.remoteId],
          set: { name, updatedAt: at },
        })
        .returning();
      return remoteAssistantOf(row!);
    },
    async get(id) {
      const [row] = await db
        .select()
        .from(schema.remoteAssistants)
        .where(eq(schema.remoteAssistants.id, id));
      return row ? remoteAssistantOf(row) : null;
    },
  };

  const credentials = schema.assistantCredentials;
  const credentialColumns = {
    userId: credentials.userId,
    clientId: credentials.clientId,
    revokedAt: credentials.revokedAt,
    authorizedAfter: credentials.authorizedAfter,
  };
  const assistantCredentials: AssistantCredentialStore = {
    async list(userId) {
      return db.select(credentialColumns).from(credentials).where(eq(credentials.userId, userId));
    },
    async get(userId, clientId) {
      const [row] = await db
        .select(credentialColumns)
        .from(credentials)
        .where(and(eq(credentials.userId, userId), eq(credentials.clientId, clientId)));
      return row ?? null;
    },
    async revoke(userId, clientId, at) {
      const changed = now();
      await db
        .insert(credentials)
        .values({ userId, clientId, revokedAt: at, createdAt: changed, updatedAt: changed })
        .onConflictDoUpdate({
          target: [credentials.userId, credentials.clientId],
          set: {
            revokedAt: sql`coalesce(${credentials.revokedAt}, excluded.revoked_at)`,
            updatedAt: changed,
          },
        });
    },
    async allow(userId, clientId) {
      // Never moves an earlier cutoff backwards.
      const rows = await db
        .update(credentials)
        .set({
          authorizedAfter: sql`case when ${credentials.authorizedAfter} is null or ${credentials.authorizedAfter} < ${credentials.revokedAt} then ${credentials.revokedAt} else ${credentials.authorizedAfter} end`,
          revokedAt: null,
          updatedAt: now(),
        })
        .where(
          and(
            eq(credentials.userId, userId),
            eq(credentials.clientId, clientId),
            isNotNull(credentials.revokedAt),
          ),
        )
        .returning({ userId: credentials.userId });
      return rows.length > 0;
    },
    async cutOff(userId, clientId, at) {
      const changed = now();
      await db
        .insert(credentials)
        .values({ userId, clientId, authorizedAfter: at, createdAt: changed, updatedAt: changed })
        .onConflictDoUpdate({
          target: [credentials.userId, credentials.clientId],
          set: {
            // Never moves an earlier cutoff backwards.
            authorizedAfter: sql`case when ${credentials.authorizedAfter} is null or ${credentials.authorizedAfter} < excluded.authorized_after then excluded.authorized_after else ${credentials.authorizedAfter} end`,
            updatedAt: changed,
          },
        });
    },
  };

  const agentKeyTable = schema.agentKeys;
  const agentKeyOf = (row: typeof agentKeyTable.$inferSelect): AgentKey => ({
    id: row.id,
    userId: row.userId,
    clientId: row.clientId,
    publicKey: row.publicKey,
    createdAt: row.createdAt,
    usedAt: row.updatedAt,
  });
  const agentKeys: AgentKeyStore = {
    async add(key) {
      const at = now();
      const [row] = await db
        .insert(agentKeyTable)
        .values({ ...key, createdAt: at, updatedAt: at })
        .returning();
      return agentKeyOf(row!);
    },
    async get(id) {
      const [row] = await db.select().from(agentKeyTable).where(eq(agentKeyTable.id, id));
      return row ? agentKeyOf(row) : null;
    },
    async list(userId, clientId) {
      const rows = await db
        .select()
        .from(agentKeyTable)
        .where(
          clientId === undefined
            ? eq(agentKeyTable.userId, userId)
            : and(eq(agentKeyTable.userId, userId), eq(agentKeyTable.clientId, clientId)),
        )
        .orderBy(desc(agentKeyTable.createdAt), desc(agentKeyTable.id));
      return rows.map(agentKeyOf);
    },
    async used(id, at) {
      await db.update(agentKeyTable).set({ updatedAt: at }).where(eq(agentKeyTable.id, id));
    },
    async remove(userId, clientId) {
      const theirs = and(eq(agentKeyTable.userId, userId), eq(agentKeyTable.clientId, clientId));
      const statements = (d: SqlDatabase) => [
        d
          .delete(schema.accountCopies)
          .where(
            inArray(
              schema.accountCopies.agentKeyId,
              d.select({ id: agentKeyTable.id }).from(agentKeyTable).where(theirs),
            ),
          ),
        d.delete(agentKeyTable).where(theirs).returning({ id: agentKeyTable.id }),
      ];
      // Not one of `Storage.atomic`'s writes: run as one only here.
      return runWrite(
        db,
        together,
        sqlWrite<number>('agentKeys.remove' as AtomicWriteName, [], {
          statements,
          read: (results) => ((results[1] as unknown[] | undefined) ?? []).length,
        }),
      );
    },
  };

  const roots = schema.rootKeys;
  const deviceKeys = schema.deviceKeys;
  // A device or ask with no passkey is an app's key (D223).
  const kindOf = (passkeyId: typeof deviceKeys.passkeyId | typeof schema.deviceJoins.passkeyId) =>
    sql<DeviceKind>`case when ${passkeyId} is null then 'app' else 'passkey' end`;
  const deviceKeyColumns = {
    id: deviceKeys.id,
    userId: deviceKeys.userId,
    kind: kindOf(deviceKeys.passkeyId),
    credentialId: deviceKeys.credentialId,
    name: deviceKeys.name,
    publicKey: deviceKeys.publicKey,
    vouch: deviceKeys.vouch,
    createdAt: deviceKeys.createdAt,
    usedAt: deviceKeys.updatedAt,
  };
  const passkeyOf = async (userId: Id<'user'>, credentialId: string) => {
    const [row] = await db
      .select({ id: schema.passkey.id })
      .from(schema.passkey)
      .where(and(eq(schema.passkey.userId, userId), eq(schema.passkey.credentialID, credentialId)));
    return row?.id ?? null;
  };
  const accountKeyTable = schema.accountKeys;
  const copyTable = schema.accountCopies;
  const handoffs = schema.accountHandoffs;
  const joins = schema.deviceJoins;
  const signInAskTable = schema.signInAsks;
  const heldTable = schema.heldAccountKeys;
  const copyOf = (row: typeof copyTable.$inferSelect): AccountCopy => ({
    connectionId: row.connectionId,
    agentKeyId: row.agentKeyId,
    permissionId: row.permissionId,
    sealed: row.sealed,
  });
  const copyRow = (copy: AccountCopy, at: Date) => ({
    ...copy,
    scope: copy.permissionId ?? 'own',
    createdAt: at,
    updatedAt: at,
  });
  const keys: KeyStore = {
    async root(userId) {
      const [row] = await db
        .select({
          userId: roots.userId,
          vouchPublicKey: roots.vouchPublicKey,
          lockPublicKey: roots.lockPublicKey,
          lockedAt: roots.lockedAt,
          createdAt: roots.createdAt,
        })
        .from(roots)
        .where(eq(roots.userId, userId));
      return row ?? null;
    },
    async setRoot(userId, { vouchPublicKey, lockPublicKey }) {
      const at = now();
      const rows = await db
        .insert(roots)
        .values({ userId, vouchPublicKey, lockPublicKey, createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: roots.userId,
          set: { vouchPublicKey, lockPublicKey, lockedAt: null, createdAt: at, updatedAt: at },
          // A root that already has a device stays until every device is locked again.
          setWhere: sql`not exists (select 1 from ${deviceKeys} where ${deviceKeys.userId} = ${userId})`,
        })
        .returning({ userId: roots.userId });
      return rows.length > 0;
    },
    async setLocked(userId, at) {
      const withLock = and(eq(roots.userId, userId), isNotNull(roots.lockPublicKey));
      await db
        .update(roots)
        .set({ lockedAt: at, updatedAt: at })
        .where(and(withLock, isNull(roots.lockedAt)));
      const [row] = await db.select({ userId: roots.userId }).from(roots).where(withLock);
      return row !== undefined;
    },
    async hasPasskey(userId, credentialId) {
      return (await passkeyOf(userId, credentialId)) !== null;
    },
    async addDevice({ kind, ...device }) {
      const passkeyId =
        kind === 'passkey' ? await passkeyOf(device.userId, device.credentialId) : null;
      if (kind === 'passkey' && !passkeyId) return null;
      const at = now();
      const [row] = await db
        .insert(deviceKeys)
        .values({ ...device, passkeyId, createdAt: at, updatedAt: at })
        .onConflictDoNothing()
        .returning(deviceKeyColumns);
      // A credential that asked to join is a device now: its ask ends.
      if (row)
        await db
          .delete(joins)
          .where(and(eq(joins.userId, device.userId), eq(joins.credentialId, device.credentialId)));
      return row ?? null;
    },
    async devices(userId) {
      return db
        .select(deviceKeyColumns)
        .from(deviceKeys)
        .where(eq(deviceKeys.userId, userId))
        .orderBy(deviceKeys.createdAt, deviceKeys.id);
    },
    async device(id) {
      const [row] = await db.select(deviceKeyColumns).from(deviceKeys).where(eq(deviceKeys.id, id));
      return row ?? null;
    },
    async rootCopy(id) {
      const [row] = await db
        .select({ rootCopy: deviceKeys.rootCopy })
        .from(deviceKeys)
        .where(eq(deviceKeys.id, id));
      return row?.rootCopy ?? null;
    },
    async used(id, at) {
      await db.update(deviceKeys).set({ updatedAt: at }).where(eq(deviceKeys.id, id));
    },
    async setJoin({ kind, ...join }) {
      const passkeyId = kind === 'passkey' ? await passkeyOf(join.userId, join.credentialId) : null;
      if (kind === 'passkey' && !passkeyId) return false;
      const at = now();
      const { credentialId, name, publicKey, expiresAt } = join;
      await db
        .insert(joins)
        .values({ ...join, passkeyId, createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: joins.userId,
          set: {
            passkeyId,
            credentialId,
            name,
            publicKey,
            expiresAt,
            createdAt: at,
            updatedAt: at,
          },
        });
      return true;
    },
    async join(userId, at) {
      const [row] = await db
        .select({
          userId: joins.userId,
          kind: kindOf(joins.passkeyId),
          credentialId: joins.credentialId,
          name: joins.name,
          publicKey: joins.publicKey,
          createdAt: joins.createdAt,
          expiresAt: joins.expiresAt,
        })
        .from(joins)
        .where(and(eq(joins.userId, userId), gte(joins.expiresAt, at)));
      return row ?? null;
    },
    async removeJoin(userId) {
      await db.delete(joins).where(eq(joins.userId, userId));
    },
    async setSignInAsk(ask) {
      const at = now();
      const { clientName, publicKey, expiresAt } = ask;
      await db
        .insert(signInAskTable)
        .values({ ...ask, answer: null, createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: signInAskTable.userId,
          set: { clientName, publicKey, expiresAt, answer: null, createdAt: at, updatedAt: at },
        });
    },
    async signInAsk(userId, at) {
      const [row] = await db
        .select({
          userId: signInAskTable.userId,
          clientName: signInAskTable.clientName,
          publicKey: signInAskTable.publicKey,
          answer: signInAskTable.answer,
          createdAt: signInAskTable.createdAt,
          expiresAt: signInAskTable.expiresAt,
        })
        .from(signInAskTable)
        .where(and(eq(signInAskTable.userId, userId), gte(signInAskTable.expiresAt, at)));
      return row ?? null;
    },
    async answerSignInAsk(userId, publicKey, answer, at) {
      const rows = await db
        .update(signInAskTable)
        .set({ answer, updatedAt: at })
        .where(
          and(
            eq(signInAskTable.userId, userId),
            eq(signInAskTable.publicKey, publicKey),
            isNull(signInAskTable.answer),
            gte(signInAskTable.expiresAt, at),
          ),
        )
        .returning({ userId: signInAskTable.userId });
      return rows.length > 0;
    },
    async removeSignInAsk(userId) {
      await db.delete(signInAskTable).where(eq(signInAskTable.userId, userId));
    },
    async rotateRoot(userId, { root, devices, accountKeys, held }) {
      if (!(await keys.root(userId))) return false;
      const at = now();
      const statements = (d: SqlDatabase) => [
        d
          .update(roots)
          .set({ ...root, updatedAt: at })
          .where(eq(roots.userId, userId)),
        ...devices.map((device) =>
          d
            .update(deviceKeys)
            .set({ vouch: device.vouch, rootCopy: device.rootCopy, updatedAt: at })
            .where(and(eq(deviceKeys.id, device.id), eq(deviceKeys.userId, userId))),
        ),
        ...accountKeys.map((key) =>
          d
            .update(accountKeyTable)
            .set({ sealed: key.sealed, updatedAt: at })
            .where(
              and(
                eq(accountKeyTable.connectionId, key.connectionId),
                eq(accountKeyTable.ownerId, userId),
              ),
            ),
        ),
        d.delete(heldTable).where(eq(heldTable.holderId, userId)),
        ...(held.length
          ? [d.insert(heldTable).values(held.map((h) => ({ ...h, createdAt: at, updatedAt: at })))]
          : []),
        d.delete(joins).where(eq(joins.userId, userId)),
      ];
      // Not one of `Storage.atomic`'s writes: run as one only here.
      await together(db, [
        sqlWrite<null>('keys.rotateRoot' as AtomicWriteName, [], { statements, read: () => null }),
      ]);
      return true;
    },
    async removeDevice(userId, id) {
      const rows = await db
        .delete(deviceKeys)
        .where(and(eq(deviceKeys.id, id), eq(deviceKeys.userId, userId)))
        .returning({ id: deviceKeys.id });
      return rows.length > 0;
    },
    async lockAccount({ connectionId, accountKey, copies, tokens }) {
      const at = now();
      const [owner] = await db
        .select({ ownerId: schema.connections.ownerId })
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId));
      if (!owner) return;
      const statements = (d: SqlDatabase) => [
        d
          .insert(accountKeyTable)
          .values({
            connectionId,
            ownerId: owner.ownerId,
            sealed: accountKey,
            createdAt: at,
            updatedAt: at,
          })
          .onConflictDoUpdate({
            target: accountKeyTable.connectionId,
            set: { sealed: accountKey, createdAt: at, updatedAt: at },
          }),
        d.delete(copyTable).where(eq(copyTable.connectionId, connectionId)),
        ...(copies.length
          ? [d.insert(copyTable).values(copies.map((c) => copyRow({ ...c, connectionId }, at)))]
          : []),
        d
          .update(schema.connections)
          .set({
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            updatedAt: at,
          })
          .where(eq(schema.connections.id, connectionId)),
      ];
      // Not one of `Storage.atomic`'s writes: run as one only here.
      await together(db, [
        sqlWrite<null>('keys.lockAccount' as AtomicWriteName, [], {
          statements,
          read: () => null,
        }),
      ]);
    },
    async accountKey(connectionId) {
      const [row] = await db
        .select({ sealed: accountKeyTable.sealed })
        .from(accountKeyTable)
        .where(eq(accountKeyTable.connectionId, connectionId));
      return row?.sealed ?? null;
    },
    async accountKeys(ownerId) {
      return db
        .select({ connectionId: accountKeyTable.connectionId, sealed: accountKeyTable.sealed })
        .from(accountKeyTable)
        .where(eq(accountKeyTable.ownerId, ownerId))
        .orderBy(accountKeyTable.createdAt, accountKeyTable.connectionId);
    },
    async addCopies(copies) {
      if (!copies.length) return;
      const at = now();
      for (const copy of copies)
        await db
          .insert(copyTable)
          .values(copyRow(copy, at))
          .onConflictDoUpdate({
            target: [copyTable.connectionId, copyTable.agentKeyId, copyTable.scope],
            set: { sealed: copy.sealed, updatedAt: at },
          });
    },
    async addHandoff(handoff, at) {
      await db.delete(handoffs).where(lt(handoffs.expiresAt, at));
      const stamp = now();
      await db.insert(handoffs).values({ ...handoff, createdAt: stamp, updatedAt: stamp });
    },
    async addApproval(approval, copies, held) {
      const at = now();
      const signatures = schema.approvalSignatures;
      const statements = (d: SqlDatabase) => [
        d
          .insert(signatures)
          .values({ ...approval, createdAt: at, updatedAt: at })
          .onConflictDoUpdate({
            target: signatures.permissionId,
            set: {
              statement: approval.statement,
              signature: approval.signature,
              signedAt: approval.signedAt,
              updatedAt: at,
            },
          }),
        d.delete(copyTable).where(eq(copyTable.permissionId, approval.permissionId)),
        ...(copies.length ? [d.insert(copyTable).values(copies.map((c) => copyRow(c, at)))] : []),
        d.delete(heldTable).where(eq(heldTable.permissionId, approval.permissionId)),
        ...(held.length
          ? [d.insert(heldTable).values(held.map((h) => ({ ...h, createdAt: at, updatedAt: at })))]
          : []),
      ];
      // Not one of `Storage.atomic`'s writes: run as one only here.
      await together(db, [
        sqlWrite<null>('keys.addApproval' as AtomicWriteName, [], {
          statements,
          read: () => null,
        }),
      ]);
    },
    async heldKeys(holderId) {
      return db
        .select({
          permissionId: heldTable.permissionId,
          connectionId: heldTable.connectionId,
          holderId: heldTable.holderId,
          sealed: heldTable.sealed,
        })
        .from(heldTable)
        .where(eq(heldTable.holderId, holderId))
        .orderBy(
          asc(heldTable.createdAt),
          asc(heldTable.permissionId),
          asc(heldTable.connectionId),
        );
    },
    async forget(permissionId) {
      const statements = (d: SqlDatabase) => [
        d.delete(copyTable).where(eq(copyTable.permissionId, permissionId)),
        d.delete(heldTable).where(eq(heldTable.permissionId, permissionId)),
      ];
      await runWrite(
        db,
        together,
        sqlWrite<null>('keys.forget' as AtomicWriteName, [], { statements, read: () => null }),
      );
    },
    async approval(permissionId) {
      const signatures = schema.approvalSignatures;
      const [row] = await db
        .select({
          permissionId: signatures.permissionId,
          statement: signatures.statement,
          signature: signatures.signature,
          signedAt: signatures.signedAt,
        })
        .from(signatures)
        .where(eq(signatures.permissionId, permissionId));
      return row ?? null;
    },
    async takeHandoff(codeHash) {
      const [row] = await db.delete(handoffs).where(eq(handoffs.codeHash, codeHash)).returning({
        codeHash: handoffs.codeHash,
        userId: handoffs.userId,
        clientId: handoffs.clientId,
        sealed: handoffs.sealed,
        expiresAt: handoffs.expiresAt,
      });
      return row ?? null;
    },
    async copies(connectionId, agentKeyId) {
      const rows = await db
        .select()
        .from(copyTable)
        .where(and(eq(copyTable.connectionId, connectionId), eq(copyTable.agentKeyId, agentKeyId)))
        .orderBy(sql`${copyTable.permissionId} is not null`, copyTable.scope);
      return rows.map(copyOf);
    },
  };

  const devices = schema.pushDevices;
  const deviceOf = (row: PushDevice): PushDevice => ({
    id: row.id,
    userId: row.userId,
    platform: row.platform,
    appId: row.appId,
    environment: row.environment,
    token: row.token,
    publicKey: row.publicKey,
    authSecret: row.authSecret,
    groups: row.groups,
    locale: row.locale,
    sessionHash: row.sessionHash,
    installId: row.installId,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
  });
  const pushDevices: PushDeviceStore = {
    async save(device, at) {
      // An install now signed in to another account starts anew there.
      await db
        .delete(devices)
        .where(
          and(
            eq(devices.platform, device.platform),
            eq(devices.token, device.token),
            ne(devices.userId, device.userId),
          ),
        );
      const values = { ...device, lastSeenAt: at };
      const changed = now();
      const [row] = await db
        .insert(devices)
        .values({ ...values, createdAt: changed, updatedAt: changed })
        .onConflictDoUpdate({
          target: [devices.platform, devices.token],
          set: { ...values, updatedAt: changed },
        })
        .returning();
      return deviceOf(row!);
    },
    async list(userId) {
      const rows = await db.select().from(devices).where(eq(devices.userId, userId));
      return rows.map(deviceOf);
    },
    async remove(userId, id) {
      const [row] = await db
        .delete(devices)
        .where(and(eq(devices.userId, userId), eq(devices.id, id)))
        .returning();
      return row ? deviceOf(row) : null;
    },
    async removeSession(sessionHash) {
      const rows = await db.delete(devices).where(eq(devices.sessionHash, sessionHash)).returning();
      return rows.map(deviceOf);
    },
  };

  const asks = schema.deviceAsks;
  const askOf = (row: DeviceAsk): DeviceAsk => ({
    id: row.id,
    ownerId: row.ownerId,
    connectionId: row.connectionId,
    capability: row.capability,
    question: row.question,
    publicKey: row.publicKey,
    answer: row.answer,
    holderId: row.holderId,
    clientId: row.clientId,
    permissionId: row.permissionId,
    createdAt: row.createdAt,
    answeredAt: row.answeredAt,
    expiresAt: row.expiresAt,
  });
  const deviceAsks: DeviceAskStore = {
    async add(ask, at) {
      await db.delete(asks).where(lt(asks.expiresAt, at));
      const [row] = await db
        .insert(asks)
        .values({ ...ask, createdAt: at })
        .returning();
      return askOf(row!);
    },
    async get(id, at, ownerId) {
      const [row] = await db
        .select()
        .from(asks)
        .where(
          and(
            eq(asks.id, id),
            gt(asks.expiresAt, at),
            ownerId ? eq(asks.ownerId, ownerId) : undefined,
          ),
        );
      return row ? askOf(row) : null;
    },
    async open({ ownerId, connectionId }, at, limit) {
      const rows = await db
        .select()
        .from(asks)
        .where(
          and(
            eq(asks.ownerId, ownerId),
            eq(asks.connectionId, connectionId),
            isNull(asks.answer),
            gt(asks.expiresAt, at),
          ),
        )
        .orderBy(desc(asks.createdAt))
        .limit(limit);
      return rows.map(askOf);
    },
    async answer({ id, ownerId, connectionId }, answer, at) {
      const rows = await db
        .update(asks)
        .set({ answer, answeredAt: at })
        .where(
          and(
            eq(asks.id, id),
            eq(asks.ownerId, ownerId),
            eq(asks.connectionId, connectionId),
            isNull(asks.answer),
            gt(asks.expiresAt, at),
          ),
        )
        .returning({ id: asks.id });
      return rows.length > 0;
    },
    async withdraw(id) {
      const rows = await db
        .delete(asks)
        .where(and(eq(asks.id, id), isNull(asks.answer)))
        .returning({ id: asks.id });
      return rows.length > 0;
    },
    async removePermission(permissionId) {
      const rows = await db
        .delete(asks)
        .where(eq(asks.permissionId, permissionId))
        .returning({ id: asks.id });
      return rows.length;
    },
  };

  const contactRows = schema.contactPreferences;
  const contactOf = (row: typeof contactRows.$inferSelect): ContactPreference => ({
    addressHash: row.addressHash,
    blockedAll: row.blockedAll,
    blockedAskers: row.blockedAskers,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
  const contactPreferences: ContactPreferenceStore = {
    async get(addressHash) {
      const [row] = await db
        .select()
        .from(contactRows)
        .where(eq(contactRows.addressHash, addressHash));
      return row ? contactOf(row) : null;
    },
    async block(addressHash, block, at) {
      const askers = contactRows.blockedAskers;
      const [row] = await db
        .insert(contactRows)
        .values({
          addressHash,
          blockedAll: 'all' in block,
          blockedAskers: 'askerId' in block ? [block.askerId] : [],
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: contactRows.addressHash,
          // What was asked before stays; a person is listed once.
          set:
            'all' in block
              ? { blockedAll: true, updatedAt: at }
              : {
                  blockedAskers: sql`case when ${dialect.listHas(askers, block.askerId)} then ${askers} else ${dialect.listAppend(askers, block.askerId)} end`,
                  updatedAt: at,
                },
        })
        .returning();
      return contactOf(row!);
    },
  };

  const personBlockRows = schema.personBlocks;
  const serverBlockRows = schema.serverBlocks;
  const peers = schema.peerKeys;
  const peerColumns = {
    server: peers.server,
    kid: peers.kid,
    publicKey: peers.publicKey,
    status: peers.status,
    signs: peers.signs,
    seenAt: peers.seenAt,
  };
  const peerKeys: PeerKeyStore = {
    async keys(server) {
      return db
        .select(peerColumns)
        .from(peers)
        .where(eq(peers.server, server))
        .orderBy(desc(sql`${peers.status} = 'pinned'`), asc(peers.createdAt), asc(peers.kid));
    },
    async pin(server, kid, publicKey, at) {
      const stamp = now();
      await db
        .insert(peers)
        .values({
          server,
          kid,
          publicKey,
          status: 'pinned',
          seenAt: at,
          createdAt: stamp,
          updatedAt: stamp,
        })
        .onConflictDoUpdate({
          target: [peers.server, peers.kid],
          set: { seenAt: at, updatedAt: stamp },
        });
    },
    async refuse(server, kid, publicKey, at) {
      const stamp = now();
      await db
        .insert(peers)
        .values({
          server,
          kid,
          publicKey,
          status: 'refused',
          seenAt: at,
          createdAt: stamp,
          updatedAt: stamp,
        })
        .onConflictDoUpdate({
          target: [peers.server, peers.kid],
          set: { seenAt: at, updatedAt: stamp },
        });
    },
    async signs(server) {
      await db
        .update(peers)
        .set({ signs: true, updatedAt: now() })
        .where(and(eq(peers.server, server), eq(peers.status, 'pinned'), eq(peers.signs, false)));
    },
    async changed() {
      return db
        .select(peerColumns)
        .from(peers)
        .where(eq(peers.status, 'refused'))
        .orderBy(asc(peers.server), asc(peers.kid));
    },
    async trust(server) {
      const stamp = now();
      const statements = (d: SqlDatabase) => [
        d.delete(peers).where(
          and(
            eq(peers.server, server),
            eq(peers.status, 'pinned'),
            exists(
              d
                .select({ one: sql`1` })
                .from(schema.peerKeys)
                .where(
                  and(eq(schema.peerKeys.server, server), eq(schema.peerKeys.status, 'refused')),
                ),
            ),
          ),
        ),
        d
          .update(peers)
          .set({ status: 'pinned', signs: false, updatedAt: stamp })
          .where(and(eq(peers.server, server), eq(peers.status, 'refused')))
          .returning({ kid: peers.kid }),
      ];
      return runWrite(
        db,
        together,
        sqlWrite<boolean>('peerKeys.trust' as AtomicWriteName, [], {
          statements,
          read: (results) => ((results[1] as unknown[] | undefined) ?? []).length > 0,
        }),
      );
    },
  };

  const blocks: BlockStore = {
    async blockPerson(blockerId, blockedId, at) {
      const rows = await db
        .insert(personBlockRows)
        .values({ blockerId, blockedId, createdAt: at })
        .onConflictDoNothing()
        .returning({ id: personBlockRows.blockedId });
      return rows.length > 0;
    },
    async unblockPerson(blockerId, blockedId) {
      const rows = await db
        .delete(personBlockRows)
        .where(
          and(eq(personBlockRows.blockerId, blockerId), eq(personBlockRows.blockedId, blockedId)),
        )
        .returning({ id: personBlockRows.blockedId });
      return rows.length > 0;
    },
    async blockServer(blockerId, server, at) {
      const rows = await db
        .insert(serverBlockRows)
        .values({ blockerId, server, createdAt: at })
        .onConflictDoNothing()
        .returning({ server: serverBlockRows.server });
      return rows.length > 0;
    },
    async unblockServer(blockerId, server) {
      const rows = await db
        .delete(serverBlockRows)
        .where(and(eq(serverBlockRows.blockerId, blockerId), eq(serverBlockRows.server, server)))
        .returning({ server: serverBlockRows.server });
      return rows.length > 0;
    },
    async list(blockerId) {
      const [people, servers] = await Promise.all([
        db
          .select({ userId: personBlockRows.blockedId, createdAt: personBlockRows.createdAt })
          .from(personBlockRows)
          .where(eq(personBlockRows.blockerId, blockerId))
          .orderBy(personBlockRows.createdAt, personBlockRows.blockedId),
        db
          .select({ server: serverBlockRows.server, createdAt: serverBlockRows.createdAt })
          .from(serverBlockRows)
          .where(eq(serverBlockRows.blockerId, blockerId))
          .orderBy(serverBlockRows.createdAt, serverBlockRows.server),
      ]);
      return { people, servers };
    },
    async between(a, b) {
      const [person] = await db
        .select({ id: personBlockRows.blockerId })
        .from(personBlockRows)
        .where(
          or(
            and(eq(personBlockRows.blockerId, a.id), eq(personBlockRows.blockedId, b.id)),
            and(eq(personBlockRows.blockerId, b.id), eq(personBlockRows.blockedId, a.id)),
          ),
        )
        .limit(1);
      if (person) return true;
      const servers = [
        ...(b.server
          ? [and(eq(serverBlockRows.blockerId, a.id), eq(serverBlockRows.server, b.server))]
          : []),
        ...(a.server
          ? [and(eq(serverBlockRows.blockerId, b.id), eq(serverBlockRows.server, a.server))]
          : []),
      ];
      if (servers.length === 0) return false;
      const [server] = await db
        .select({ id: serverBlockRows.blockerId })
        .from(serverBlockRows)
        .where(or(...servers))
        .limit(1);
      return !!server;
    },
  };

  const nicknameRows = schema.accessNicknames;
  const nicknames: NicknameStore = {
    async list(userId) {
      return db
        .select({ targetId: nicknameRows.targetId, nickname: nicknameRows.nickname })
        .from(nicknameRows)
        .where(eq(nicknameRows.userId, userId));
    },
    async set(userId, targetId, nickname) {
      if (nickname === null) {
        await db
          .delete(nicknameRows)
          .where(and(eq(nicknameRows.userId, userId), eq(nicknameRows.targetId, targetId)));
        return;
      }
      const at = now();
      await db
        .insert(nicknameRows)
        .values({ userId, targetId, nickname, createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: [nicknameRows.userId, nicknameRows.targetId],
          set: { nickname, updatedAt: at },
        });
    },
    async find(userId, nickname) {
      const rows: { targetId: Id<'user'> }[] = await db
        .select({ targetId: nicknameRows.targetId })
        .from(nicknameRows)
        .where(
          and(
            eq(nicknameRows.userId, userId),
            sql`lower(${nicknameRows.nickname}) = ${nickname.toLowerCase()}`,
          ),
        );
      return rows.map((row) => row.targetId);
    },
  };

  const links = schema.shareLinks;
  const savedLinks = schema.savedShareLinks;
  const shareLink = (row: typeof links.$inferSelect): ShareLink => ({
    ...row,
    terms: parsePermissionTerms(row.terms),
  });
  const shareLinks: ShareLinkStore = {
    async create(link, at) {
      const [row] = await db
        .insert(links)
        .values({ ...link, terms: checkPermissionTerms(link.terms), createdAt: at })
        .returning();
      return shareLink(row!);
    },
    async get(id, ownerId) {
      const [row] = await db
        .select()
        .from(links)
        .where(and(eq(links.id, id), ownerId ? eq(links.ownerId, ownerId) : undefined));
      return row ? shareLink(row) : null;
    },
    async byToken(tokenHash) {
      const [row] = await db.select().from(links).where(eq(links.tokenHash, tokenHash));
      return row ? shareLink(row) : null;
    },
    async list(ownerId) {
      const rows = await db
        .select()
        .from(links)
        .where(eq(links.ownerId, ownerId))
        .orderBy(desc(links.createdAt), desc(links.id));
      return rows.map(shareLink);
    },
    async revoke(id, ownerId, at, reason) {
      const [row] = await db
        .update(links)
        .set({ status: 'revoked', revokedAt: at, revokeReason: reason })
        .where(and(eq(links.id, id), eq(links.ownerId, ownerId), eq(links.status, 'active')))
        .returning();
      return row ? shareLink(row) : null;
    },
    async use(id, at) {
      const [row] = await db
        .update(links)
        .set({ uses: sql`${links.uses} + 1`, lastUsedAt: at })
        .where(
          and(
            eq(links.id, id),
            eq(links.status, 'active'),
            lte(links.validFrom, at),
            gt(links.expiresAt, at),
            or(isNull(links.maxUses), lt(links.uses, links.maxUses)),
          ),
        )
        .returning();
      return row ? shareLink(row) : null;
    },
    async dropConnection(ownerId, connectionId, capabilities, at) {
      if (!capabilities.length) return [];
      const rows = await db
        .update(links)
        .set({ status: 'revoked', revokedAt: at, revokeReason: 'account_removed' })
        .where(
          and(
            eq(links.ownerId, ownerId),
            eq(links.connectionId, connectionId),
            inArray(links.capability, capabilities),
            eq(links.status, 'active'),
          ),
        )
        .returning({ id: links.id });
      return rows.map((row) => row.id);
    },
    async save(userId, linkId, nickname, at) {
      const [made] = await db
        .insert(savedLinks)
        .values({ userId, linkId, nickname, createdAt: at })
        .onConflictDoNothing({ target: [savedLinks.userId, savedLinks.linkId] })
        .returning();
      if (made) return { saved: made, created: true };
      const [row] = await db
        .select()
        .from(savedLinks)
        .where(and(eq(savedLinks.userId, userId), eq(savedLinks.linkId, linkId)));
      return { saved: row!, created: false };
    },
    async saved(id, userId) {
      const [row] = await db
        .select()
        .from(savedLinks)
        .where(and(eq(savedLinks.id, id), userId ? eq(savedLinks.userId, userId) : undefined));
      return row ?? null;
    },
    async listSaved(userId) {
      return db
        .select()
        .from(savedLinks)
        .where(eq(savedLinks.userId, userId))
        .orderBy(desc(savedLinks.createdAt), desc(savedLinks.id));
    },
    async renameSaved(id, userId, nickname) {
      const [row] = await db
        .update(savedLinks)
        .set({ nickname })
        .where(and(eq(savedLinks.id, id), eq(savedLinks.userId, userId)))
        .returning();
      return row ?? null;
    },
    async removeSaved(id, userId) {
      const rows = await db
        .delete(savedLinks)
        .where(and(eq(savedLinks.id, id), eq(savedLinks.userId, userId)))
        .returning({ id: savedLinks.id });
      return rows.length > 0;
    },
  };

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
  // `executions` are its two views, each only ever seeing its own `effect`.
  const runs = schema.templateExecutions;
  const writes = eq(runs.effect, 'mutation');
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
                      writes,
                      eq(runs.permissionId, permissionId),
                      eq(runs.status, 'pending_review'),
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
        .where(and(writes, eq(runs.status, 'pending_review'), lte(runs.expiresAt, at)));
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
    async start(id, ownerId, at) {
      const [row] = await db
        .update(runs)
        .set({ status: 'running', decidedAt: at, dispatchedAt: at })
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
        .where(and(writes, eq(runs.id, id), eq(runs.status, 'running')))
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

  const sends = schema.pushDeliveries;
  const pushQueue = leaseQueue(db, sends);
  const pushDeliveries: PushDeliveryStore = {
    queue: (rows, at) => pushQueue.add(rows, at),
    async claim(at, leaseUntil, limit, ids) {
      if (ids && !ids.length) return [];
      return pushQueue.claim(at, leaseUntil, limit, ids ? inArray(sends.id, ids) : undefined);
    },
    finish: (id, outcome, at) => pushQueue.finish(eq(sends.id, id), at, { outcome }),
    retry: (id, at, outcome) => pushQueue.retry(id, at, { outcome }),
    async drop(notificationId, outcome, at) {
      await pushQueue.finish(
        and(
          eq(sends.notificationId, notificationId),
          eq(sends.action, 'show'),
          eq(sends.attempts, 0),
        )!,
        at,
        { outcome },
      );
    },
    async shown(notificationId) {
      const rows: { deviceId: Id<'pushDevice'> }[] = await db
        .selectDistinct({ deviceId: sends.deviceId })
        .from(sends)
        .where(
          and(
            eq(sends.notificationId, notificationId),
            eq(sends.action, 'show'),
            gt(sends.attempts, 0),
          ),
        )
        .orderBy(sends.deviceId);
      return rows.map((r) => r.deviceId);
    },
  };

  // People, over Better Auth's own tables (D118): read here, written by
  // Better Auth at sign-in, a role changed or an account removed here.
  const { user: people, account: signIns, oauthConsent: consents, oauthClient: clients } = schema;
  const accountOf = (
    row: Pick<typeof people.$inferSelect, keyof typeof personColumns>,
  ): AccountRecord => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role === 'admin' ? 'admin' : 'member',
    username: row.username ?? null,
    usernameConfirmed: row.usernameConfirmed ?? false,
    image: row.image ?? null,
    emailVerified: row.emailVerified ?? false,
    publicProfile: row.publicProfile ?? false,
    requireOwnAgentApproval: row.requireOwnAgentApproval ?? false,
    locale: row.locale ?? 'en-GB',
    timezone: row.timezone ?? 'Europe/London',
    guest: row.guest ?? false,
    approval: row.approval ?? null,
    twoStep: row.twoFactorEnabled ?? false,
    createdAt: row.createdAt,
  });
  const personColumns = {
    id: people.id,
    email: people.email,
    name: people.name,
    role: people.role,
    username: people.username,
    usernameConfirmed: people.usernameConfirmed,
    image: people.image,
    emailVerified: people.emailVerified,
    publicProfile: people.publicProfile,
    requireOwnAgentApproval: people.requireOwnAgentApproval,
    locale: people.locale,
    timezone: people.timezone,
    guest: people.guest,
    approval: people.approval,
    twoFactorEnabled: people.twoFactorEnabled,
    createdAt: people.createdAt,
  };
  const consentColumns = {
    id: consents.id,
    userId: consents.userId,
    clientId: consents.clientId,
    createdAt: consents.createdAt,
  };
  /** A consent found by its person: Better Auth's `user_id` may be null, but not on these. */
  const consentOf = (
    row: Omit<Consent, 'userId'> & { userId: Id<'user'> | null },
    userId: Id<'user'>,
  ): Consent => ({ ...row, userId });
  const onePerson = async (where: SQL) => {
    const [row] = await db.select(personColumns).from(people).where(where);
    return row ? accountOf(row) : null;
  };
  const accounts: AccountStore = {
    find: (id) => onePerson(eq(people.id, id)),
    byEmail: (email) => onePerson(eq(people.email, email.trim().toLowerCase())),
    byUsername: (username) => onePerson(eq(people.username, username)),
    async list() {
      const rows = await db.select(personColumns).from(people).orderBy(people.createdAt, people.id);
      return rows.map(accountOf);
    },
    async countAdmins() {
      const [row] = await db.select({ n: count() }).from(people).where(eq(people.role, 'admin'));
      return Number(row?.n ?? 0);
    },
    async setRole(id, role) {
      const rows = await db
        .update(people)
        .set({ role, updatedAt: now() })
        .where(eq(people.id, id))
        .returning({ id: people.id });
      return rows.length > 0;
    },
    async setApproval(id, approval) {
      const rows = await db
        .update(people)
        .set({ approval, updatedAt: now() })
        .where(eq(people.id, id))
        .returning({ id: people.id });
      return rows.length > 0;
    },
    async delete(id) {
      const rows = await db.delete(people).where(eq(people.id, id)).returning({ id: people.id });
      return rows.length > 0;
    },
    async unconfirmed(before, limit) {
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(and(eq(people.emailVerified, false), lt(people.createdAt, before)))
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async staleGuests(before, limit) {
      const { connections: owned, passkey: passkeys } = schema;
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(
          and(
            eq(people.guest, true),
            lt(people.createdAt, before),
            // A sign-in of their own makes them someone who uses the server.
            not(
              exists(
                db.select({ id: signIns.id }).from(signIns).where(eq(signIns.userId, people.id)),
              ),
            ),
            not(
              exists(
                db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, people.id)),
              ),
            ),
            not(
              exists(db.select({ id: owned.id }).from(owned).where(eq(owned.ownerId, people.id))),
            ),
            // A permission they gave or hold that still runs, or a request
            // still open at `before`: one ends at the first of its answer, its
            // withdrawal and its lapse.
            not(
              exists(
                db
                  .select({ id: grants.id })
                  .from(grants)
                  .where(
                    or(
                      and(
                        or(eq(grants.ownerId, people.id), eq(grants.holderId, people.id)),
                        live(before),
                      ),
                      and(
                        eq(grants.ownerId, people.id),
                        gte(grants.requestExpiresAt, before),
                        or(isNull(grants.decidedAt), gte(grants.decidedAt, before)),
                        or(isNull(grants.endedAt), gte(grants.endedAt, before)),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async idleStandIns(domain, before, limit) {
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(
          and(
            like(people.email, `%@${domain}`),
            lt(people.createdAt, before),
            not(
              exists(
                db
                  .select({ id: grants.id })
                  .from(grants)
                  .where(or(eq(grants.ownerId, people.id), eq(grants.holderId, people.id))),
              ),
            ),
            // Someone blocked them: kept, so the block holds when they ask again (D144).
            not(
              exists(
                db
                  .select({ id: personBlockRows.blockedId })
                  .from(personBlockRows)
                  .where(eq(personBlockRows.blockedId, people.id)),
              ),
            ),
          ),
        )
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async signedInBy(providerId, accountId) {
      const [row] = await db
        .select({ userId: signIns.userId })
        .from(signIns)
        .where(and(eq(signIns.providerId, providerId), eq(signIns.accountId, accountId)));
      return row?.userId ?? null;
    },
    async forgetSignIns(providerId) {
      const rows = await db
        .delete(signIns)
        .where(eq(signIns.providerId, providerId))
        .returning({ id: signIns.id });
      return rows.length;
    },
    async consents(userId) {
      const rows = await db
        .select(consentColumns)
        .from(consents)
        .where(eq(consents.userId, userId))
        .orderBy(desc(consents.createdAt), desc(consents.id));
      return rows.map((row) => consentOf(row, userId));
    },
    async consent(userId, clientId) {
      const [row] = await db
        .select(consentColumns)
        .from(consents)
        .where(and(eq(consents.userId, userId), eq(consents.clientId, clientId)));
      return row ? consentOf(row, userId) : null;
    },
    async addConsent(userId, clientId, at) {
      const [row] = await db
        .insert(consents)
        .values({ id: uuidv7(), userId, clientId, scopes: [], createdAt: at, updatedAt: at })
        .returning(consentColumns);
      return consentOf(row!, userId);
    },
    async clientName(clientId) {
      const [row] = await db
        .select({ name: clients.name })
        .from(clients)
        .where(eq(clients.clientId, clientId));
      return row?.name ?? null;
    },
    async clientRedirects(clientId) {
      const [row] = await db
        .select({ redirectUris: clients.redirectUris })
        .from(clients)
        .where(eq(clients.clientId, clientId));
      return row ? [...row.redirectUris] : null;
    },
    async clients(clientIds) {
      if (!clientIds.length) return [];
      const rows = await db
        .select({
          clientId: clients.clientId,
          name: clients.name,
          softwareId: clients.softwareId,
          redirectUris: clients.redirectUris,
        })
        .from(clients)
        .where(inArray(clients.clientId, clientIds));
      return rows.map((row) => ({
        clientId: row.clientId,
        name: row.name ?? null,
        softwareId: row.softwareId ?? null,
        redirectUris: [...row.redirectUris],
      }));
    },
  };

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
            .where(eq(runs.status, 'pending_review')),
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
      const lapsedHold = and(writes, eq(runs.status, 'pending_review'), lte(runs.expiresAt, at));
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

  return storageOf({
    // Better Auth's own handle, opaque outside `@embassys/auth` (D118).
    auth: drizzleAdapter(db, { provider: dialect.authProvider, schema }) as unknown as AuthDatabase,
    accounts,
    system: {
      connections,
      accessLog,
      nonces,
      reservedUsernames,
      remoteAssistants,
      assistantCredentials,
      agentKeys,
      keys,
      pushDevices,
      deviceAsks,
      notifications: notificationStore,
      pushDeliveries,
      mcpSubscriptions,
      mcpDeliveries,
      questions,
      nicknames,
      shareLinks,
      settings,
      invites,
      rateLimits,
      permissions,
      actions,
      executions,
      audit,
      eventOutbox,
      cleanup,
      contactPreferences,
      blocks,
      peerKeys,
      attachmentUploads,
    },
    async atomic(build) {
      const built = build({
        permissions: permissionWrites,
        actions: actionWrites,
        audit: auditWrites,
      });
      if (!built.every(isSqlWrite)) throw new Error('atomic runs only the writes it builds');
      return (await together(db, [...built])) as never;
    },
  });
}

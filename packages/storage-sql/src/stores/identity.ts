import {
  type AgentKey,
  type AgentKeyStore,
  type AssistantCredentialStore,
  type AtomicWriteName,
  type NonceStore,
  type RemoteAssistantStore,
  type ReservedUsernameStore,
} from '@embassys/storage';
import { and, desc, eq, gt, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { runWrite, sqlWrite } from '../atomic.ts';
import { type SqlDatabase } from '../database.ts';
import { remoteAssistantOf, type StoreContext } from './context.ts';

export function createIdentityStores({ db, schema, dialect, now }: StoreContext) {
  const { together } = dialect;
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

  return { nonces, reservedUsernames, remoteAssistants, assistantCredentials, agentKeys };
}

import {
  type AccountCopy,
  type AtomicWriteName,
  type DeviceKind,
  type Id,
  type KeyStore,
} from '@embassys/storage';
import { and, asc, eq, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { runWrite, sqlWrite } from '../atomic.ts';
import { type SqlDatabase } from '../database.ts';
import { type StoreContext } from './context.ts';

export function createKeyStore({ db, schema, dialect, now }: StoreContext): KeyStore {
  const { together } = dialect;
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

  return keys;
}

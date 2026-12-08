import {
  checkPermissionTerms,
  parsePermissionTerms,
  type AtomicWriteName,
  type BlockStore,
  type ContactPreference,
  type ContactPreferenceStore,
  type Id,
  type NicknameStore,
  type PeerKeyStore,
  type ShareLink,
  type ShareLinkStore,
} from '@embassys/storage';
import { and, asc, desc, eq, exists, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { runWrite, sqlWrite } from '../atomic.ts';
import { type SqlDatabase } from '../database.ts';
import { type StoreContext } from './context.ts';

export function createSocialStores({ db, schema, dialect, now }: StoreContext) {
  const { together } = dialect;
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

  return { contactPreferences, peerKeys, blocks, nicknames, shareLinks };
}

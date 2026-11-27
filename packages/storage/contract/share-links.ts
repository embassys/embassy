import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { NewShareLink, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER, nothing } from './harness.ts';

/** Share links and saved links. */
export function shareLinks(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('share links', () => {
    const HOUR = 3_600_000;
    const link = (over: Partial<NewShareLink> = {}): NewShareLink => ({
      ownerId: OWNER,
      capability: 'email.search',
      connectionId: null,
      input: { query_search: 'from:a@example.com' },
      terms: { returned_fields: ['id', 'subject'] },
      tokenHash: 'hash-1',
      tokenPrefix: 'prefix-1',
      label: 'For the accountant',
      validFrom: NOW,
      expiresAt: new Date(NOW.getTime() + 24 * HOUR),
      maxUses: 2,
      ...over,
    });

    test('kept with their terms, found by token, listed newest first per owner', async () => {
      const first = await storage.system.shareLinks.create(link(), NOW);
      expect(first).toMatchObject({
        ...link(),
        status: 'active',
        uses: 0,
        lastUsedAt: null,
        revokedAt: null,
        revokeReason: null,
        createdAt: NOW,
      });
      const second = await storage.system.shareLinks.create(
        link({ tokenHash: 'hash-2' }),
        new Date(NOW.getTime() + 1),
      );
      await storage.system.shareLinks.create(link({ ownerId: OTHER, tokenHash: 'hash-3' }), NOW);
      expect(await storage.system.shareLinks.get(first.id)).toEqual(first);
      expect(await storage.system.shareLinks.byToken('hash-2')).toEqual(second);
      expect(await storage.system.shareLinks.byToken('nope')).toBeNull();
      expect(await storage.system.shareLinks.get(nothing('shareLink'))).toBeNull();
      expect((await storage.system.shareLinks.list(OWNER)).map((l) => l.id)).toEqual([
        second.id,
        first.id,
      ]);
      await expect(storage.system.shareLinks.create(link(), NOW)).rejects.toThrow();
    });

    test('a use is counted only while active, started, unended and with uses left', async () => {
      const made = await storage.system.shareLinks.create(link(), NOW);
      const later = new Date(NOW.getTime() + HOUR);
      expect(await storage.system.shareLinks.use(made.id, later)).toMatchObject({
        uses: 1,
        lastUsedAt: later,
      });
      const [a, b] = await Promise.all([
        storage.system.shareLinks.use(made.id, later),
        storage.system.shareLinks.use(made.id, later),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((await storage.system.shareLinks.get(made.id))?.uses).toBe(2);

      const ended = await storage.system.shareLinks.create(
        link({ tokenHash: 'h-e', maxUses: null }),
        NOW,
      );
      expect(
        await storage.system.shareLinks.use(ended.id, new Date(NOW.getTime() + 25 * HOUR)),
      ).toBeNull();
      const early = await storage.system.shareLinks.create(
        link({ tokenHash: 'h-f', validFrom: later }),
        NOW,
      );
      expect(await storage.system.shareLinks.use(early.id, NOW)).toBeNull();
      expect(await storage.system.shareLinks.use(nothing('shareLink'), NOW)).toBeNull();
    });

    test('revoked by its owner once, and with the account it reads', async () => {
      const saved = await storage.system.connections.save(account());
      const made = await storage.system.shareLinks.create(link({ connectionId: saved.id }), NOW);
      expect(await storage.system.shareLinks.revoke(made.id, OTHER, NOW, null)).toBeNull();
      expect(await storage.system.shareLinks.revoke(made.id, OWNER, NOW, 'done')).toMatchObject({
        status: 'revoked',
        revokedAt: NOW,
        revokeReason: 'done',
      });
      expect(await storage.system.shareLinks.revoke(made.id, OWNER, NOW, null)).toBeNull();
      expect(await storage.system.shareLinks.use(made.id, NOW)).toBeNull();

      const other = await storage.system.shareLinks.create(
        link({ connectionId: saved.id, tokenHash: 'hash-2' }),
        NOW,
      );
      const kinds = ['email.search'];
      expect(await storage.system.shareLinks.dropConnection(OTHER, saved.id, kinds, NOW)).toEqual(
        [],
      );
      expect(
        await storage.system.shareLinks.dropConnection(OWNER, saved.id, ['calendar.events'], NOW),
      ).toEqual([]);
      expect(await storage.system.shareLinks.dropConnection(OWNER, saved.id, kinds, NOW)).toEqual([
        other.id,
      ]);
      expect(await storage.system.shareLinks.get(other.id)).toMatchObject({
        status: 'revoked',
        revokeReason: 'account_removed',
      });
      await storage.system.connections.remove(OWNER, saved.id);
      expect((await storage.system.shareLinks.get(other.id))?.connectionId).toBeNull();
    });

    test('saved once per person, renamed and removed only by them', async () => {
      const made = await storage.system.shareLinks.create(link(), NOW);
      const { saved, created } = await storage.system.shareLinks.save(OTHER, made.id, 'Taxes', NOW);
      expect(created).toBe(true);
      expect(saved).toMatchObject({ userId: OTHER, linkId: made.id, nickname: 'Taxes' });
      const again = await storage.system.shareLinks.save(OTHER, made.id, null, NOW);
      expect(again).toEqual({ saved, created: false });
      expect(await storage.system.shareLinks.saved(saved.id)).toEqual(saved);
      expect(await storage.system.shareLinks.saved(nothing('savedShareLink'))).toBeNull();
      expect(await storage.system.shareLinks.listSaved(OTHER)).toEqual([saved]);
      expect(await storage.system.shareLinks.listSaved(OWNER)).toEqual([]);
      expect(await storage.system.shareLinks.renameSaved(saved.id, OWNER, 'x')).toBeNull();
      expect(await storage.system.shareLinks.renameSaved(saved.id, OTHER, null)).toMatchObject({
        nickname: null,
      });
      expect(await storage.system.shareLinks.removeSaved(saved.id, OWNER)).toBe(false);
      expect(await storage.system.shareLinks.removeSaved(saved.id, OTHER)).toBe(true);
      expect(await storage.system.shareLinks.listSaved(OTHER)).toEqual([]);
    });

    test('uses through a link are logged, paged and counted with it', async () => {
      const made = await storage.system.shareLinks.create(link(), NOW);
      await storage.system.accessLog.record({
        ownerId: OWNER,
        actor: 'link',
        requesterId: null,
        shareLinkId: made.id,
        capability: 'email.search',
        connectionId: null,
        outcome: 'ok',
        records: 1,
        at: NOW,
      });
      const [entry] = await storage.system.accessLog.page({ ownerId: OWNER, limit: 5 });
      expect(entry).toMatchObject({
        shareLinkId: made.id,
        permissionId: null,
        requesterId: null,
      });
      expect(await storage.system.accessLog.page({ permissionId: made.id, limit: 5 })).toHaveLength(
        1,
      );
      expect(
        await storage.system.accessLog.uses(OWNER, {
          role: 'owner',
          since: NOW,
          until: new Date(NOW.getTime() + 1),
        }),
      ).toEqual([{ at: NOW, outcome: 'ok', counterpart: null, viaLink: true }]);
    });

    test('go with their owner, and saved ones with the person who saved them', async () => {
      const made = await storage.system.shareLinks.create(link(), NOW);
      await storage.system.shareLinks.save(OTHER, made.id, null, NOW);
      await harness.deleteUser(OTHER);
      expect(await storage.system.shareLinks.listSaved(OTHER)).toEqual([]);
      await storage.system.shareLinks.save(OWNER, made.id, null, NOW);
      await harness.deleteUser(OWNER);
      expect(await storage.system.shareLinks.get(made.id)).toBeNull();
    });
  });
}

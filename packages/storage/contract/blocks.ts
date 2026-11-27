import { beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OTHER, OWNER, THIRD } from './harness.ts';

/** Who each person blocked: people and servers (D144). */
export function blocks(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('blocks', () => {
    const later = new Date(NOW.getTime() + 60_000);
    const here = (id: typeof OWNER) => ({ id, server: null });
    beforeEach(() => harness.addUser('third', 'third@example.com'));

    test('a person is blocked once, listed oldest first, and unblocked once', async () => {
      const store = storage.system.blocks;
      expect(await store.list(OWNER)).toEqual({ people: [], servers: [] });
      expect(await store.blockPerson(OWNER, THIRD, later)).toBe(true);
      expect(await store.blockPerson(OWNER, OTHER, NOW)).toBe(true);
      expect(await store.blockPerson(OWNER, OTHER, later)).toBe(false);
      expect(await store.list(OWNER)).toEqual({
        people: [
          { userId: OTHER, createdAt: NOW },
          { userId: THIRD, createdAt: later },
        ],
        servers: [],
      });
      expect(await store.list(OTHER)).toEqual({ people: [], servers: [] });
      expect(await store.unblockPerson(OWNER, OTHER)).toBe(true);
      expect(await store.unblockPerson(OWNER, OTHER)).toBe(false);
      expect((await store.list(OWNER)).people).toEqual([{ userId: THIRD, createdAt: later }]);
    });

    test('a server is blocked once and unblocked once', async () => {
      const store = storage.system.blocks;
      expect(await store.blockServer(OWNER, 'acme', NOW)).toBe(true);
      expect(await store.blockServer(OWNER, 'acme', later)).toBe(false);
      expect(await store.blockServer(OWNER, 'beta', later)).toBe(true);
      expect((await store.list(OWNER)).servers).toEqual([
        { server: 'acme', createdAt: NOW },
        { server: 'beta', createdAt: later },
      ]);
      expect(await store.unblockServer(OWNER, 'acme')).toBe(true);
      expect(await store.unblockServer(OWNER, 'acme')).toBe(false);
      expect((await store.list(OWNER)).servers).toEqual([{ server: 'beta', createdAt: later }]);
    });

    test('stops both ways, for a person and for everyone on a blocked server', async () => {
      const store = storage.system.blocks;
      const fromAcme = { id: THIRD, server: 'acme' };
      expect(await store.between(here(OWNER), here(OTHER))).toBe(false);
      await store.blockPerson(OWNER, OTHER, NOW);
      expect(await store.between(here(OWNER), here(OTHER))).toBe(true);
      expect(await store.between(here(OTHER), here(OWNER))).toBe(true);
      expect(await store.between(here(OTHER), fromAcme)).toBe(false);
      await store.blockServer(OTHER, 'acme', NOW);
      expect(await store.between(here(OTHER), fromAcme)).toBe(true);
      expect(await store.between(fromAcme, here(OTHER))).toBe(true);
      // Only that server: the same person asking from another is not.
      expect(await store.between(here(OTHER), { id: THIRD, server: 'beta' })).toBe(false);
      expect(await store.between(here(OWNER), fromAcme)).toBe(false);
    });

    test('goes with either account', async () => {
      const store = storage.system.blocks;
      await store.blockPerson(OWNER, OTHER, NOW);
      await store.blockPerson(THIRD, OWNER, NOW);
      await store.blockServer(OTHER, 'acme', NOW);
      await harness.deleteUser(OTHER);
      expect(await store.list(OWNER)).toEqual({ people: [], servers: [] });
      expect(await store.list(OTHER)).toEqual({ people: [], servers: [] });
      await harness.deleteUser(OWNER);
      expect(await store.list(THIRD)).toEqual({ people: [], servers: [] });
    });
  });
}

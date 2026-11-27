import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OTHER, OWNER } from './harness.ts';

/** What guests asked not to get, by a hash of their address (D129). */
export function contactPreferences(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('contact preferences', () => {
    const later = new Date(NOW.getTime() + 60_000);

    test('nothing until an address asks, then each person once, and everyone kept', async () => {
      const store = storage.system.contactPreferences;
      expect(await store.get('hash-1')).toBeNull();
      expect(await store.block('hash-1', { askerId: OWNER }, NOW)).toEqual({
        addressHash: 'hash-1',
        blockedAll: false,
        blockedAskers: [OWNER],
        createdAt: NOW,
        updatedAt: NOW,
      });
      await store.block('hash-1', { askerId: OWNER }, NOW);
      await store.block('hash-1', { askerId: OTHER }, NOW);
      expect(await store.get('hash-1')).toMatchObject({
        blockedAll: false,
        blockedAskers: [OWNER, OTHER],
      });
      await store.block('hash-1', { all: true }, later);
      await store.block('hash-1', { askerId: OWNER }, later);
      expect(await store.get('hash-1')).toEqual({
        addressHash: 'hash-1',
        blockedAll: true,
        blockedAskers: [OWNER, OTHER],
        createdAt: NOW,
        updatedAt: later,
      });
      expect(await store.block('hash-2', { all: true }, NOW)).toMatchObject({
        blockedAll: true,
        blockedAskers: [],
      });
      expect(await store.get('hash-3')).toBeNull();
    });

    test('outlives the accounts it names', async () => {
      await storage.system.contactPreferences.block('hash-1', { askerId: OTHER }, NOW);
      await harness.deleteUser(OTHER);
      expect(await storage.system.contactPreferences.get('hash-1')).toMatchObject({
        blockedAskers: [OTHER],
      });
    });
  });
}

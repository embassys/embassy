import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, NOW } from './harness.ts';

/** Other servers' keys as first seen (D205). */
export function peerKeys(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('peer keys', () => {
    const later = new Date(NOW.getTime() + 60_000);

    test('a pinned key is kept as first seen; a different one is refused until trusted', async () => {
      const peers = storage.system.peerKeys;
      expect(await peers.keys('acme')).toEqual([]);
      await peers.pin('acme', 'k1', 'pub-1', NOW);
      await peers.pin('acme', 'k1', 'pub-1', later);
      expect(await peers.keys('acme')).toEqual([
        {
          server: 'acme',
          kid: 'k1',
          publicKey: 'pub-1',
          status: 'pinned',
          signs: false,
          seenAt: later,
        },
      ]);
      await peers.signs('acme');
      expect((await peers.keys('acme'))[0]!.signs).toBe(true);

      expect(await peers.trust('acme')).toBe(false);
      await peers.refuse('acme', 'k2', 'pub-2', NOW);
      await peers.refuse('acme', 'k2', 'pub-2', later);
      // Pinning it again does not trust it.
      await peers.pin('acme', 'k2', 'pub-2', later);
      expect((await peers.keys('acme')).map((k) => [k.kid, k.status])).toEqual([
        ['k1', 'pinned'],
        ['k2', 'refused'],
      ]);
      expect(await peers.changed()).toEqual([
        {
          server: 'acme',
          kid: 'k2',
          publicKey: 'pub-2',
          status: 'refused',
          signs: false,
          seenAt: later,
        },
      ]);
      expect(await peers.keys('other')).toEqual([]);

      expect(await peers.trust('acme')).toBe(true);
      expect(await peers.keys('acme')).toEqual([
        {
          server: 'acme',
          kid: 'k2',
          publicKey: 'pub-2',
          status: 'pinned',
          signs: false,
          seenAt: later,
        },
      ]);
      expect(await peers.changed()).toEqual([]);
    });
  });
}

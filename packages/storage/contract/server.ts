import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW } from './harness.ts';

/** Federation nonces. */
export function nonces(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('nonces', () => {
    test('refuses a nonce seen before, per key', async () => {
      expect(await storage.system.nonces.remember('key-1', 'n-1', 300)).toBe(true);
      expect(await storage.system.nonces.remember('key-1', 'n-1', 300)).toBe(false);
      expect(await storage.system.nonces.remember('key-2', 'n-1', 300)).toBe(true);
    });

    test('accepts a nonce again once it has expired', async () => {
      harness.setNow(NOW);
      expect(await storage.system.nonces.remember('key-1', 'n-1', 300)).toBe(true);
      harness.setNow(new Date(NOW.getTime() + 299_000));
      expect(await storage.system.nonces.remember('key-1', 'n-1', 300)).toBe(false);
      harness.setNow(new Date(NOW.getTime() + 301_000));
      expect(await storage.system.nonces.remember('key-1', 'n-1', 300)).toBe(true);
    });
  });
}

/** The server's settings. */
export function settings(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('settings', () => {
    test('creates a value once', async () => {
      expect(await storage.system.settings.get('k')).toBeNull();
      expect(await storage.system.settings.create('k', 'first')).toBe(true);
      expect(await storage.system.settings.create('k', 'second')).toBe(false);
      expect(await storage.system.settings.get('k')).toBe('first');
    });

    test('swaps only while the value is unchanged', async () => {
      await storage.system.settings.create('k', 'a');
      expect(await storage.system.settings.swap('k', 'a', 'b')).toBe(true);
      expect(await storage.system.settings.swap('k', 'a', 'c')).toBe(false);
      expect(await storage.system.settings.swap('missing', 'a', 'c')).toBe(false);
      expect(await storage.system.settings.get('k')).toBe('b');
      expect(await storage.system.settings.get('missing')).toBeNull();
    });

    test('puts a value over another', async () => {
      await storage.system.settings.put('k', 'a');
      await storage.system.settings.put('k', 'b');
      expect(await storage.system.settings.get('k')).toBe('b');
    });
  });
}

/** Rate-limit counters. */
export function rateLimits(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('rate limits', () => {
    test('counts attempts per key within a window', async () => {
      expect(await storage.system.rateLimits.hit('a', 60, NOW)).toBe(1);
      expect(await storage.system.rateLimits.hit('a', 60, new Date(NOW.getTime() + 1000))).toBe(2);
      expect(await storage.system.rateLimits.hit('b', 60, NOW)).toBe(1);
    });

    test('starts a new window once the last one ended', async () => {
      await storage.system.rateLimits.hit('a', 60, NOW);
      await storage.system.rateLimits.hit('a', 60, NOW);
      expect(await storage.system.rateLimits.hit('a', 60, new Date(NOW.getTime() + 59_000))).toBe(
        3,
      );
      expect(await storage.system.rateLimits.hit('a', 60, new Date(NOW.getTime() + 60_000))).toBe(
        1,
      );
      expect(await storage.system.rateLimits.hit('a', 60, new Date(NOW.getTime() + 61_000))).toBe(
        2,
      );
    });

    test('reads a count without adding to it', async () => {
      expect(await storage.system.rateLimits.count('c', 60, NOW)).toBe(0);
      await storage.system.rateLimits.hit('c', 60, NOW);
      await storage.system.rateLimits.hit('c', 60, NOW);
      expect(await storage.system.rateLimits.count('c', 60, new Date(NOW.getTime() + 59_000))).toBe(
        2,
      );
      expect(await storage.system.rateLimits.count('c', 60, new Date(NOW.getTime() + 60_000))).toBe(
        0,
      );
      expect(await storage.system.rateLimits.hit('c', 60, new Date(NOW.getTime() + 1000))).toBe(3);
    });

    test('charges several buckets at once, each in its own window', async () => {
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
      const buckets = [
        { key: 'm', windowSeconds: 60 },
        { key: 'w', windowSeconds: 7 * 86400 },
      ];
      expect(await storage.system.rateLimits.charge(buckets, NOW)).toEqual([
        { key: 'm', count: 1, endsAt: at(60) },
        { key: 'w', count: 1, endsAt: at(7 * 86400) },
      ]);
      expect(await storage.system.rateLimits.charge(buckets.toReversed(), at(30))).toEqual([
        { key: 'w', count: 2, endsAt: at(7 * 86400) },
        { key: 'm', count: 2, endsAt: at(60) },
      ]);
      // The minute ended; the week goes on.
      expect(await storage.system.rateLimits.charge(buckets, at(61))).toEqual([
        { key: 'm', count: 1, endsAt: at(121) },
        { key: 'w', count: 3, endsAt: at(7 * 86400) },
      ]);
      expect(await storage.system.rateLimits.count('w', 7 * 86400, at(86400))).toBe(3);
      expect(await storage.system.rateLimits.charge([], NOW)).toEqual([]);
    });
  });
}

/**
 * The behavior every `Cache` must have, as a test suite, like `storageContract`
 * for storage. A deployment's own cache (Redis, say) runs it with a way to get
 * an empty one; each test uses keys of its own.
 */
import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Cache } from '../src/index.ts';

export function cacheContract(name: string, open: () => Promise<Cache>): void {
  describe(`${name} cache`, () => {
    let cache: Cache;
    const key = (k: string) => `contract:${crypto.randomUUID()}:${k}`;

    beforeAll(async () => {
      cache = await open();
    });

    test('a value set is read back until it is deleted', async () => {
      const k = key('a');
      expect(await cache.get(k)).toBeNull();
      await cache.set(k, 'one', 60);
      expect(await cache.get(k)).toBe('one');
      await cache.set(k, 'two', 60);
      expect(await cache.get(k)).toBe('two');
      await cache.delete(k);
      expect(await cache.get(k)).toBeNull();
      // Deleting what is not there is not an error.
      await cache.delete(k);
    });

    test('values are strings, kept exactly', async () => {
      const k = key('b');
      const value = JSON.stringify({ text: 'é ü 😀', empty: '', nested: { n: 1 } });
      await cache.set(k, value, 60);
      expect(await cache.get(k)).toBe(value);
      await cache.set(k, '', 60);
      expect(await cache.get(k)).toBe('');
    });

    test('keys are separate', async () => {
      const [a, b] = [key('c'), key('d')];
      await cache.set(a, 'a', 60);
      await cache.set(b, 'b', 60);
      await cache.delete(a);
      expect(await cache.get(a)).toBeNull();
      expect(await cache.get(b)).toBe('b');
    });

    test('a value is gone once its time to live passed', async () => {
      const k = key('e');
      await cache.set(k, 'short', 1);
      expect(await cache.get(k)).toBe('short');
      await new Promise((done) => setTimeout(done, 1_100));
      expect(await cache.get(k)).toBeNull();
    });
  });
}

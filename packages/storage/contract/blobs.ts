/**
 * The behavior every `BlobStore` must have, as a test suite, like
 * `cacheContract` for caches. A deployment's own blob store (S3 or R2, say)
 * runs it with a way to get an empty one; each test uses keys of its own.
 */
import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { BlobStore } from '../src/index.ts';

export function blobContract(name: string, open: () => Promise<BlobStore>): void {
  describe(`${name} blob store`, () => {
    let blobs: BlobStore;
    const key = (k: string) => `contract/${crypto.randomUUID()}/${k}`;

    beforeAll(async () => {
      blobs = await open();
    });

    test('bytes stored are read back intact until deleted', async () => {
      const k = key('a');
      expect(await blobs.get(k)).toBeNull();
      const first = new Uint8Array([0, 1, 2, 255, 128, 64]);
      await blobs.put(k, first);
      expect(await blobs.get(k)).toEqual(first);
      const second = new Uint8Array([9, 8, 7]);
      await blobs.put(k, second);
      expect(await blobs.get(k)).toEqual(second);
      await blobs.delete(k);
      expect(await blobs.get(k)).toBeNull();
      // Deleting what is not there is not an error.
      await blobs.delete(k);
    });

    test('keys are separate and empty bytes are preserved', async () => {
      const [a, b] = [key('b'), key('c')];
      await blobs.put(a, new Uint8Array(0));
      await blobs.put(b, new Uint8Array([42]));
      expect(await blobs.get(a)).toEqual(new Uint8Array(0));
      await blobs.delete(a);
      expect(await blobs.get(a)).toBeNull();
      expect(await blobs.get(b)).toEqual(new Uint8Array([42]));
      await blobs.delete(b);
    });
  });
}

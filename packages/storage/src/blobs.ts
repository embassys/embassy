/** The optional binary blob store for staged attachments. */

/**
 * A binary blob store a deployment may plug in (such as S3 or R2) so staged
 * attachment bytes live outside the database. Values are opaque bytes (the
 * core seals them before writing); `blobContract` (`@embassys/storage/contract`)
 * is what an implementation must pass. Left out, Embassy keeps sealed chunks
 * in its own database.
 */
export interface BlobStore {
  /** Stores `data` under `key`, replacing any earlier value. */
  put(key: string, data: Uint8Array<ArrayBuffer>): Promise<void>;
  /** The bytes stored under `key`, or null when none. */
  get(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /** Removes `key`; deleting what is not there is not an error. */
  delete(key: string): Promise<void>;
}

/** A blob store in this process's memory: for tests, and the reference for `blobContract`. */
export function memoryBlobStore(): BlobStore {
  const values = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    async put(key, data) {
      values.set(key, new Uint8Array(data));
    },
    async get(key) {
      const found = values.get(key);
      return found ? new Uint8Array(found) : null;
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

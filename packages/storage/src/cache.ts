/** The optional shared cache. */

/**
 * A shared cache a deployment may plug in (such as Redis), so instances share
 * what they would otherwise read from the database or fetch on every request.
 * Values are strings and each expires `ttlSeconds` after it was set. It is
 * never the record of anything: a missing or expired value is read again.
 * Embassy never puts permissions, grants, requests, held writes, the access
 * log or provider tokens in it. `cacheContract` (`@embassys/storage/contract`)
 * is what an implementation must pass.
 */
export interface Cache {
  /** The value, or null when there is none or it expired. */
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/** A cache in this process's memory: for tests, and the reference for `cacheContract`. */
export function memoryCache(now: () => number = () => Date.now()): Cache {
  const values = new Map<string, { value: string; until: number }>();
  return {
    async get(key) {
      const found = values.get(key);
      if (!found) return null;
      if (found.until <= now()) {
        values.delete(key);
        return null;
      }
      return found.value;
    },
    async set(key, value, ttlSeconds) {
      values.set(key, { value, until: now() + ttlSeconds * 1000 });
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

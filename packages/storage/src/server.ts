/** The server's own state: settings, federation nonces and rate-limit counters. */

/** Remembers signature nonces so a signed call cannot be replayed (see `@embassys/central`). */
export interface NonceStore {
  /** False when this key ID and nonce were already seen and have not expired. */
  remember(keyid: string, nonce: string, ttlSeconds: number): Promise<boolean>;
}

/**
 * Small named values the server keeps for itself, such as its wrapped data key
 * and the settings the admin chose. Values are text; secrets in them are
 * sealed before they get here.
 */
export interface SettingsStore {
  get(key: string): Promise<string | null>;
  /** Stores the value only when the key has none yet; false when it already had one. */
  create(key: string, value: string): Promise<boolean>;
  /** Replaces the value only while it still equals `expected`; false when it changed. */
  swap(key: string, expected: string, value: string): Promise<boolean>;
  /** Stores the value, replacing any other. */
  put(key: string, value: string): Promise<void>;
}

/** One counter `charge` counts on: its key and the length of its windows. */
export interface RateBucket {
  key: string;
  windowSeconds: number;
}

/** A counter after `charge`: attempts in its current window, this one included, and when the window ends. */
export interface RateCount {
  key: string;
  count: number;
  endsAt: Date;
}

/**
 * Counts attempts per key in fixed windows, shared by every isolate or
 * instance. A row is kept until its window ends, and the scheduled job
 * sweeps it then.
 */
export interface RateLimitStore {
  /**
   * Counts one attempt for `key` and returns how many there were in the
   * current window, including this one. A window starts with the first attempt
   * after the previous one ended.
   */
  hit(key: string, windowSeconds: number, now: Date): Promise<number>;
  /**
   * Counts one attempt for each bucket, as `hit` does, in one statement; one
   * count per bucket, in the order given. Keys must differ.
   */
  charge(buckets: readonly RateBucket[], now: Date): Promise<RateCount[]>;
  /** How many attempts `key` has in its current window, counting none; 0 once it ended. */
  count(key: string, windowSeconds: number, now: Date): Promise<number>;
}

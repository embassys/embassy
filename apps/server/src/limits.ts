/**
 * Embassy's own limits, counted in the database so every instance shares
 * them (D134): wrong passwords per account, sign-in links per address,
 * codes sent and wrong codes per address (D191), and blocks and reports per
 * account (D144). None counts per client address, which is the proxy's or
 * the WAF's to limit. Nothing is counted for an address no account has,
 * except codes, which can make an account when anyone may join: those are
 * counted by a keyed hash of the address, so the table holds none. Secrets nobody can guess (the deploy secret, an
 * invite, a reset link) are not limited: a lock on them would let anyone
 * keep their owner out. A deployment's own limits (`shouldThrottle`, D61)
 * come on top.
 */
import type { RateLimitStore } from '@embassys/storage';
import { pageError } from './errors.ts';

/** Failures allowed per key, per window; past them the key is paused until its window ends. */
export const LIMITS = {
  /** Wrong passwords signing in to one account. */
  password: { max: 10, windowSeconds: 15 * 60 },
  /** Wrong current passwords changing one account's password. */
  'change-password': { max: 5, windowSeconds: 15 * 60 },
  /** Sign-in links emailed to one address, whoever asks. */
  'sign-in-link': { max: 3, windowSeconds: 15 * 60 },
  /** Codes and sign-up notes emailed to one address, whoever asks (D191), by a hash of it. */
  'sign-in-code': { max: 5, windowSeconds: 15 * 60 },
  /**
   * Wrong codes typed for one address, by a hash of it (D191): a code is
   * eight letters and digits (D226), some 7.7 × 10^11 of them, so the ten
   * guesses an hour allowed (three per code) have about one chance in
   * 7.7 × 10^10 of finding the one sent.
   */
  'email-code': { max: 10, windowSeconds: 60 * 60 },
  /** Blocks one account makes a day: blocking someone on another server can make their stand-in (D144). */
  block: { max: 100, windowSeconds: 24 * 60 * 60 },
  /** Reports one account sends Embassys a day (D144). */
  report: { max: 20, windowSeconds: 24 * 60 * 60 },
} as const;
export type LimitName = keyof typeof LIMITS;

export interface Limits {
  /** Refuses with 429 while `key` has had `name`'s most failures in its window. */
  check(name: LimitName, key: string): Promise<void>;
  /** Counts one for `key` (a failure, or a link sent); how many it has in its window. */
  add(name: LimitName, key: string): Promise<number>;
}

export function limits(rateLimits: RateLimitStore): Limits {
  return {
    async check(name, key) {
      const { max, windowSeconds } = LIMITS[name];
      if ((await rateLimits.count(`${name}:${key}`, windowSeconds, new Date())) >= max)
        throw pageError(
          429,
          'Too many attempts. Wait a few minutes and try again.',
          'rate_limited',
        );
    },
    add: (name, key) => rateLimits.hit(`${name}:${key}`, LIMITS[name].windowSeconds, new Date()),
  };
}

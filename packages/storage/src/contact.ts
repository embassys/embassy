/**
 * What people emailed as guests asked not to get (D129): every request, or
 * those from some people. Kept by a keyed hash of the address, never the
 * address, so a guest who opted out leaves no address behind once their
 * account goes; the server makes the hash.
 */
import type { Id } from './ids.ts';

export interface ContactPreference {
  /** The server's keyed SHA-256 of the lowercase address, hex. */
  addressHash: string;
  /** No requests from anyone. */
  blockedAll: boolean;
  /** No requests from these people. */
  blockedAskers: Id<'user'>[];
  createdAt: Date;
  updatedAt: Date;
}

/** What an address asked not to get: everything, or one person's requests. */
export type ContactBlock = { all: true } | { askerId: Id<'user'> };

export interface ContactPreferenceStore {
  /** What this address asked not to get; null when it asked nothing. */
  get(addressHash: string): Promise<ContactPreference | null>;
  /**
   * Adds to what this address asked not to get, keeping what it asked
   * before: blocking everyone stays, and a person is listed once.
   */
  block(addressHash: string, block: ContactBlock, now: Date): Promise<ContactPreference>;
}

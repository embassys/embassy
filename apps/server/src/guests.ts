/**
 * Guests (D124, D129): people the `onUnknownEmail` hook added for an address
 * someone's assistant asked, who have no account of their own. Their request
 * email is its own kind (`guest_request`), naming who asks by verified
 * address and carrying two links that work without signing in: one that
 * declines that request, and one that stops requests to the address, from
 * that person or from anyone ("don't contact me").
 *
 * What an address asked not to get is kept by the keyring's keyed hash of
 * the address (`contactPreferences`), never the address, so it outlives the
 * guest's account. A blocked address is refused before the hook is asked, as
 * an unknown one is (`target_not_found`), and gets no email; opting out lapses
 * the guest's open requests it covers.
 *
 * The scheduled job deletes a guest nobody needs any more: no sign-in of
 * their own, no connected account or running permission, and no request open
 * for `guestRetentionDays`, through the normal account deletion. The audit
 * trail keeps its events, which name IDs, not addresses.
 */
import type { EmbassyAuth } from '@embassys/auth';
import {
  declineClaim,
  SEALED,
  SealedValueError,
  unsubscribeClaim,
  type Connections,
  type Keyring,
  type Permissions,
  type UnsubscribeClaim,
} from '@embassys/core';
import type { Mail } from '@embassys/mail';
import { idOf, parseId, type Id, type Permission, type Storage } from '@embassys/storage';
import { askerOf } from './asker.ts';
import type { ResolvedClients } from './clients.ts';
import type { Log } from './log.ts';
import { removeAccount } from './people.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a guest nobody needs is kept, by default. */
export const GUEST_RETENTION_DAYS = 30;
/** Guests deleted by one run of the job; the rest wait for the next. */
const SWEEP = 100;

/** What a request to a guest is emailed with, from the notifier. */
export interface GuestNote {
  to: string;
  userId: Id<'user'>;
  /** The request. */
  subjectId: string;
  /** What is asked, the words after "wants to": "see your calendar". */
  asks: string;
  /** The first sign-in link that opens the request, minted only when it is sent. */
  url: () => Promise<string>;
}

export interface GuestsOptions {
  storage: Storage;
  keyring: Keyring;
  auth: EmbassyAuth;
  /** Removes a deleted guest's accounts at providers, if it connected any. */
  connections: Pick<Connections, 'removeAll'>;
  permissions: () => Permissions;
  publicUrl: string;
  clients: ResolvedClients;
  retentionDays: number;
  log: Log;
  /** Runs work after the response, in order (the notifier's chain). */
  later: (task: () => Promise<void>) => void;
  /** Tells the notifier and MCP events that a request lapsed. */
  lapsed: (id: Id<'permission'>) => Promise<void>;
  now?: () => Date;
}

/** An unsubscribe link, read: who it is for and whose requests it is about. */
export interface OptOut {
  claim: UnsubscribeClaim;
  /** The person whose request the email was about, by name; null once they are gone. */
  askerName: string | null;
}

export class Guests {
  private readonly options: GuestsOptions;
  private readonly declines;
  private readonly optOuts;

  constructor(options: GuestsOptions) {
    this.options = options;
    this.declines = options.keyring.vault.box(SEALED.declineLink, declineClaim);
    this.optOuts = options.keyring.vault.box(SEALED.unsubscribeLink, unsubscribeClaim);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Whether this address asked not to get requests from this person, or from anyone. */
  async blocked(email: string, askerId: Id<'user'>): Promise<boolean> {
    const preference = await this.options.storage.system.contactPreferences.get(
      await this.options.keyring.hashAddress(email),
    );
    return !!preference && (preference.blockedAll || preference.blockedAskers.includes(askerId));
  }

  /** The link that declines this request without signing in; it works while the request waits. */
  async declineUrl(permission: Permission): Promise<string> {
    const token = await this.declines.seal({ owner: permission.ownerId }, permission.id);
    return `${this.options.publicUrl}/requests/${permission.id}/decline?t=${encodeURIComponent(token)}`;
  }

  /** The link that stops requests to `email`, from `askerId` or from anyone. */
  async unsubscribeUrl(guestId: Id<'user'>, email: string, askerId: Id<'user'>): Promise<string> {
    const token = await this.optOuts.seal(
      { guest: guestId, asker: askerId, address: await this.options.keyring.hashAddress(email) },
      undefined,
    );
    return `${this.options.publicUrl}/unsubscribe?t=${encodeURIComponent(token)}`;
  }

  /** The waiting request a decline link is for, or null for a link that is not, or no longer, one. */
  async declinable(raw: string, token: string): Promise<Permission | null> {
    const id = parseId('permission', raw);
    if (!id) return null;
    let owner: string;
    try {
      ({ owner } = await this.declines.open(token, id));
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
    const permission = await this.options.storage.system.permissions.get(id);
    if (!permission || permission.ownerId !== owner) return null;
    return permission.status === 'pending' && permission.requestExpiresAt > this.now()
      ? permission
      : null;
  }

  /** Declines it as its owner would, once; null when it no longer waits. */
  async decline(raw: string, token: string): Promise<Permission | null> {
    const permission = await this.declinable(raw, token);
    if (!permission) return null;
    try {
      return await this.options.permissions().deny(permission.ownerId, permission.id);
    } catch {
      // Decided at the same moment by another click or the app.
      return null;
    }
  }

  /** What an unsubscribe link is for, or null for one this server did not make. */
  async optOut(token: string): Promise<OptOut | null> {
    let claim: UnsubscribeClaim;
    try {
      claim = await this.optOuts.open(token, undefined);
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
    const asker = await this.options.auth.accounts.find(idOf('user', claim.asker));
    return { claim, askerName: asker ? asker.name || asker.username || asker.email : null };
  }

  /**
   * Records what the address asked not to get, and lapses the guest's open
   * requests it covers: every one, or that person's.
   */
  async stop(claim: UnsubscribeClaim, what: 'all' | 'asker'): Promise<void> {
    const { storage } = this.options;
    const now = this.now();
    const askerId = idOf('user', claim.asker);
    await storage.system.contactPreferences.block(
      claim.address,
      what === 'all' ? { all: true } : { askerId },
      now,
    );
    const guest = await this.options.auth.accounts.find(idOf('user', claim.guest));
    // Only the guest the email went to, while the address is still theirs.
    if (!guest?.guest || (await this.options.keyring.hashAddress(guest.email)) !== claim.address)
      return;
    const lapsed = await storage.system.permissions.lapse(
      { ownerId: guest.id, ...(what === 'asker' ? { holderId: askerId } : {}) },
      now,
    );
    for (const permission of lapsed) {
      await storage.system.actions.settle(permission.id, 'expired', now);
      this.options.later(() => this.options.lapsed(permission.id));
    }
  }

  /**
   * The email for a request to a guest with no sign-in of their own, or null
   * to send none: the request no longer waits, the address asked not to get
   * it, or who asks has no confirmed address to show.
   */
  async mail(note: GuestNote): Promise<Mail | null> {
    const { storage, auth, clients, log } = this.options;
    const permission = await storage.system.permissions.get(idOf('permission', note.subjectId));
    if (!permission || permission.status !== 'pending') return null;
    if (await this.blocked(note.to, permission.holderId)) return null;
    const asker = await auth.accounts.find(permission.holderId);
    if (!asker) return null;
    // Someone on another server is known by their address there (D50, D139).
    const { name, address: askerEmail } = askerOf(asker);
    if (!askerEmail) {
      log.warn('guest_email.unconfirmed_asker', {});
      return null;
    }
    const store = (platform: 'ios' | 'android') =>
      clients.mobileApps.find((app) => app.platform === platform && app.storeUrl)?.storeUrl;
    return {
      kind: 'guest_request',
      to: note.to,
      url: await note.url(),
      askerName: name,
      askerEmail,
      kindLabel: note.asks,
      declineUrl: await this.declineUrl(permission),
      unsubscribeUrl: await this.unsubscribeUrl(note.userId, note.to, permission.holderId),
      appStoreUrl: store('ios'),
      playStoreUrl: store('android'),
    };
  }

  /** Deletes guests nobody has needed for `guestRetentionDays`; how many went. */
  async sweep(now = this.now()): Promise<number> {
    const { storage, auth, connections } = this.options;
    const before = new Date(now.getTime() - this.options.retentionDays * DAY_MS);
    let deleted = 0;
    for (const id of await storage.accounts.staleGuests(before, SWEEP)) {
      const account = await auth.accounts.find(id);
      if (!account?.guest) continue;
      await removeAccount(auth, storage, connections, account);
      deleted++;
    }
    return deleted;
  }
}

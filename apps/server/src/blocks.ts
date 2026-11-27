/**
 * Blocking (D144): a person blocks someone here, someone on another server,
 * or everyone on another server. A block stops requests both ways, as
 * Envoy's did: whoever asks across it is told the person isn't there
 * (`target_not_found`), as for someone nobody has, so the blocked person
 * learns nothing more. Blocking also ends what was between them, without
 * telling the person blocked: a request to the blocker lapses as one left
 * unanswered does, and a permission the blocker gave ends as one that ran
 * out (D141). What the blocker asked for or holds is withdrawn or revoked as
 * they would themselves. Unblocking restores nothing.
 *
 * Someone on another server is blocked by the stand-in they have here
 * (D133), made for the block when they never asked, and kept while it is
 * blocked, so the block holds when they ask again.
 */
import { isStandIn, type Account, type EmbassyAuth } from '@embassys/auth';
import { parseAddress, validName } from '@embassys/central';
import type { Permissions } from '@embassys/core';
import type { BlockParty, Id, Permission, Storage } from '@embassys/storage';
import { grantStatus, isRequest } from './permission-api.ts';

export interface BlocksOptions {
  storage: Storage;
  auth: EmbassyAuth;
  permissions: () => Permissions;
  /** This server's name in the directory; null when it has not joined. */
  name: () => string | null;
  /** Runs work after the response, in order (the notifier's chain). */
  later: (task: () => Promise<void>) => void;
  /** Tells the notifier and MCP events that a request lapsed. */
  lapsed: (id: Id<'permission'>) => Promise<void>;
  now?: () => Date;
}

/** What a block ended: Envoy's `grants_revoked` and `requests_withdrawn`. */
export interface Ended {
  grants: number;
  requests: number;
}

/** Why a block was refused. */
export type BlockRefusal = 'user_not_found' | 'self_block' | 'server_invalid' | 'own_server';

/** The server a stand-in asks from; null for someone with an account here. */
export function serverOf(account: { email: string; username: string | null }): string | null {
  if (!isStandIn(account) || !account.username) return null;
  return account.username.slice(account.username.indexOf('@') + 1) || null;
}

export function partyOf(account: Account): BlockParty {
  return { id: account.id, server: serverOf(account) };
}

export class Blocks {
  private readonly options: BlocksOptions;

  constructor(options: BlocksOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Whether a block stands between someone asking and the person they ask. */
  async between(askerId: Id<'user'>, target: Account): Promise<boolean> {
    if (askerId === target.id) return false;
    const asker = await this.options.auth.accounts.find(askerId);
    if (!asker) return false;
    return this.options.storage.system.blocks.between(partyOf(asker), partyOf(target));
  }

  /**
   * Whether someone here blocked a person on another server they want to
   * ask, or that server, or that person blocked them: asked from this side,
   * before the call leaves.
   */
  async outgoing(callerId: Id<'user'>, address: { handle: string; tenant: string }) {
    const standIn = await this.standIn(`${address.handle}@${address.tenant}`);
    return this.options.storage.system.blocks.between(
      { id: callerId, server: null },
      // Someone who never asked here has no stand-in, so only their server can be blocked.
      standIn ? partyOf(standIn) : { id: callerId, server: address.tenant },
    );
  }

  /** The stand-in someone on another server has here, by their address (`bob@acme`). */
  private async standIn(address: string): Promise<Account | null> {
    const found = await this.options.storage.accounts.byUsername(address.toLowerCase());
    return found && isStandIn(found) ? found : null;
  }

  /**
   * The address a handle names, as central knows people: a username here is
   * on this server, and `handle@server` on that one. Null for nobody here,
   * or for another server's person while this one has not joined.
   */
  async addressOf(raw: string): Promise<{ server: string; handle: string } | null> {
    const own = this.options.name();
    if (!own) return null;
    const target = raw.trim().replace(/^@/, '');
    const address = target.includes('@') ? parseAddress(target) : null;
    if (address?.tenant && address.tenant !== own)
      return { server: address.tenant, handle: address.handle };
    const found = await this.options.auth.accounts.byName(address ? address.handle : target);
    return found?.username && !isStandIn(found) ? { server: own, handle: found.username } : null;
  }

  /** The person a handle names: a username here, or `handle@server` for someone on another. */
  private async resolve(raw: string): Promise<Account | null> {
    const { auth } = this.options;
    const target = raw.trim().replace(/^@/, '');
    const own = this.options.name();
    const address = target.includes('@') ? parseAddress(target) : null;
    if (address?.tenant && address.tenant !== own) {
      if (!own) return null;
      const name = `${address.handle}@${address.tenant}`;
      return (await this.standIn(name)) ?? auth.accounts.standIn(name, address.handle);
    }
    const found = await auth.accounts.byName(address ? address.handle : target);
    return found && !isStandIn(found) ? found : null;
  }

  async blockPerson(
    blockerId: Id<'user'>,
    handle: string,
  ): Promise<{ person: Account; ended: Ended } | { refused: BlockRefusal }> {
    const person = await this.resolve(handle);
    if (!person) return { refused: 'user_not_found' };
    if (person.id === blockerId) return { refused: 'self_block' };
    await this.options.storage.system.blocks.blockPerson(blockerId, person.id, this.now());
    const ended = await this.end(blockerId, async (other) => other === person.id);
    return { person, ended };
  }

  async blockServer(
    blockerId: Id<'user'>,
    raw: string,
  ): Promise<{ server: string; ended: Ended } | { refused: BlockRefusal }> {
    const server = raw.trim().toLowerCase();
    if (!validName(server)) return { refused: 'server_invalid' };
    if (server === this.options.name()) return { refused: 'own_server' };
    await this.options.storage.system.blocks.blockServer(blockerId, server, this.now());
    const ended = await this.end(blockerId, async (other) => {
      const account = await this.options.auth.accounts.find(other);
      return !!account && serverOf(account) === server;
    });
    return { server, ended };
  }

  unblockPerson(blockerId: Id<'user'>, blockedId: Id<'user'>): Promise<boolean> {
    return this.options.storage.system.blocks.unblockPerson(blockerId, blockedId);
  }

  unblockServer(blockerId: Id<'user'>, server: string): Promise<boolean> {
    return this.options.storage.system.blocks.unblockServer(blockerId, server.toLowerCase());
  }

  /**
   * Ends what is between the blocker and everyone `blocked` says yes to:
   * quietly where the blocker is the one asked or giving, and as the blocker
   * would where they asked or hold.
   */
  private async end(
    blockerId: Id<'user'>,
    blocked: (other: Id<'user'>) => Promise<boolean>,
  ): Promise<Ended> {
    const { storage } = this.options;
    const permissions = this.options.permissions();
    const now = this.now();
    const { given, received } = await permissions.list(blockerId);
    const ended: Ended = { grants: 0, requests: 0 };
    const asking = new Set<Id<'user'>>();
    for (const { permission } of [...given, ...received]) {
      const own = permission.ownerId === blockerId;
      const other = own ? permission.holderId : permission.ownerId;
      if (other === blockerId || !(await blocked(other))) continue;
      if (isRequest(permission)) {
        if (permission.status !== 'pending' || permission.requestExpiresAt <= now) continue;
        if (own) asking.add(other);
        else if (await tryEnd(() => permissions.withdraw(blockerId, permission.id)))
          ended.requests += 1;
      } else if (grantStatus(permission, now) === 'active') {
        const end = own
          ? () => permissions.endQuietly(blockerId, permission.id)
          : () => permissions.revoke(blockerId, permission.id);
        if (await tryEnd(end)) ended.grants += 1;
      }
    }
    // Requests to the blocker lapse, as ones left unanswered do.
    for (const holderId of asking) {
      const lapsed = await storage.system.permissions.lapse({ ownerId: blockerId, holderId }, now);
      for (const permission of lapsed) {
        await storage.system.actions.settle(permission.id, 'expired', now);
        this.options.later(() => this.options.lapsed(permission.id));
      }
      ended.requests += lapsed.length;
    }
    return ended;
  }
}

/** Runs one ending; false when it was decided or ended at the same moment elsewhere. */
async function tryEnd(end: () => Promise<Permission>): Promise<boolean> {
  try {
    await end();
    return true;
  } catch {
    return false;
  }
}

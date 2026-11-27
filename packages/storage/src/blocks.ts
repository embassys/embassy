/**
 * Who a person blocked (D144): another person (someone here, or the stand-in
 * a person on another server has here, D133), or a whole server by its name
 * in the directory. A block stops requests both ways; the server checks it
 * with `between` wherever someone is asked. Blocks go with the blocker's
 * account and with the blocked person's; a stand-in someone blocked is kept,
 * so the block holds when they ask again.
 */
import type { Id } from './ids.ts';

/** Who one person blocked, oldest first. */
export interface Blocked {
  people: { userId: Id<'user'>; createdAt: Date }[];
  servers: { server: string; createdAt: Date }[];
}

/** A party to a request, with the server they ask from when it is another one. */
export interface BlockParty {
  id: Id<'user'>;
  /** The other server a stand-in asks from; null for someone with an account here. */
  server: string | null;
}

export interface BlockStore {
  /** Blocks a person; false when they were already blocked. */
  blockPerson(blockerId: Id<'user'>, blockedId: Id<'user'>, now: Date): Promise<boolean>;
  /** Ends a block; false when there was none. */
  unblockPerson(blockerId: Id<'user'>, blockedId: Id<'user'>): Promise<boolean>;
  /** Blocks everyone on another server; false when it was already blocked. */
  blockServer(blockerId: Id<'user'>, server: string, now: Date): Promise<boolean>;
  /** Ends a server's block; false when there was none. */
  unblockServer(blockerId: Id<'user'>, server: string): Promise<boolean>;
  list(blockerId: Id<'user'>): Promise<Blocked>;
  /**
   * Whether either blocked the other, or the other's server: a block stops
   * requests both ways, so neither can ask the other.
   */
  between(a: BlockParty, b: BlockParty): Promise<boolean>;
}

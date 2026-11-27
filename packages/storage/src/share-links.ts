/** Share links and the links people keep. */
import type { Id } from './ids.ts';
import type { PermissionTerms } from './terms.ts';

/**
 * A share link (the client API's `/v1/share-links`): one
 * fixed read of one of the owner's accounts, by anyone holding its token,
 * until it ends or its uses run out. Only the token's SHA-256 is kept.
 */
export interface ShareLink {
  id: Id<'shareLink'>;
  ownerId: Id<'user'>;
  capability: string;
  /** The account it reads; null once that account was removed. */
  connectionId: Id<'connection'> | null;
  /** The inputs every read runs with, without paging. */
  input: Record<string, unknown>;
  /** What the owner chose: `returned_fields`, `bindings` (`./terms.ts`). */
  terms: PermissionTerms;
  tokenHash: string;
  /** The token's first characters after its scheme, to tell links apart. */
  tokenPrefix: string;
  /** The owner's own name for it. */
  label: string | null;
  status: 'active' | 'revoked';
  validFrom: Date;
  expiresAt: Date;
  /** Null for no limit. */
  maxUses: number | null;
  uses: number;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** The owner's words, or `account_removed` when its account was removed. */
  revokeReason: string | null;
  createdAt: Date;
}

export type NewShareLink = Pick<
  ShareLink,
  | 'ownerId'
  | 'capability'
  | 'connectionId'
  | 'input'
  | 'terms'
  | 'tokenHash'
  | 'tokenPrefix'
  | 'label'
  | 'validFrom'
  | 'expiresAt'
  | 'maxUses'
>;

/** A share link someone kept in their list, with their own name for it. */
export interface SavedShareLink {
  id: Id<'savedShareLink'>;
  userId: Id<'user'>;
  linkId: Id<'shareLink'>;
  nickname: string | null;
  createdAt: Date;
}

export interface ShareLinkStore {
  create(link: NewShareLink, now: Date): Promise<ShareLink>;
  /** One link, or only when `ownerId` owns it. */
  get(id: Id<'shareLink'>, ownerId?: Id<'user'>): Promise<ShareLink | null>;
  /** The link whose token has this SHA-256 (hex). */
  byToken(tokenHash: string): Promise<ShareLink | null>;
  /** Every link of the owner's, newest first, the ID breaking ties. */
  list(ownerId: Id<'user'>): Promise<ShareLink[]>;
  /** Revokes one of the owner's active links; null when it is not one. */
  revoke(
    id: Id<'shareLink'>,
    ownerId: Id<'user'>,
    now: Date,
    reason: string | null,
  ): Promise<ShareLink | null>;
  /**
   * Counts one use of an active link that has not ended and has a use left;
   * null otherwise. Concurrent uses of its last one cannot both succeed.
   */
  use(id: Id<'shareLink'>, now: Date): Promise<ShareLink | null>;
  /** Revokes the owner's active links on this account for these capabilities, as `account_removed`; their IDs. */
  dropConnection(
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    capabilities: string[],
    now: Date,
  ): Promise<Id<'shareLink'>[]>;
  /** Keeps a link in the user's list, once; the row already there when it is. */
  save(
    userId: Id<'user'>,
    linkId: Id<'shareLink'>,
    nickname: string | null,
    now: Date,
  ): Promise<{ saved: SavedShareLink; created: boolean }>;
  /** One kept link, or only when `userId` kept it. */
  saved(id: Id<'savedShareLink'>, userId?: Id<'user'>): Promise<SavedShareLink | null>;
  /** The user's saved links, newest first, the ID breaking ties. */
  listSaved(userId: Id<'user'>): Promise<SavedShareLink[]>;
  /** Renames one of the user's saved links; null when it is not theirs. */
  renameSaved(
    id: Id<'savedShareLink'>,
    userId: Id<'user'>,
    nickname: string | null,
  ): Promise<SavedShareLink | null>;
  /** Removes one of the user's saved links; false when it is not theirs. */
  removeSaved(id: Id<'savedShareLink'>, userId: Id<'user'>): Promise<boolean>;
}

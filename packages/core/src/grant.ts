/**
 * What a run is allowed under (`Access.run`): the owner's own data, a
 * permission and the accounts it may use now, or a share link. A grant is
 * `Authorized` only when the code that decides minted it: `Permissions` (the
 * permission a call matched, a held write's permission), `ShareLinks` (a
 * link checked and spent) and `ownerGrant`, for a person's own data. Nothing
 * outside this package can make one: `mint` is not exported from it, and the
 * type's brand is a symbol no other module can name, so a plain object does
 * not type-check, and `Access` refuses one at run time too.
 *
 * `Access` reads everything that depends on who may run from the grant: the
 * owner, the person asking, the accounts, the parts left out and the owner's
 * choices (the terms), the limiter's key, page-cursor bindings and the access
 * log's permission or link.
 */
import type { Id, Permission, PermissionTerms, ShareLink } from '@embassys/storage';

declare const authorized: unique symbol;

/** The person's own data, on all their accounts. */
export interface OwnerGrant {
  readonly kind: 'owner';
  readonly ownerId: Id<'user'>;
}

/** A live permission, on the accounts it may use for this call. */
export interface PermissionGrant {
  readonly kind: 'permission';
  readonly permission: Permission;
  /** Of the permission's accounts, those this call may run on (the assistant's own limits applied). */
  readonly accounts: readonly Id<'connection'>[];
}

/** A share link read by whoever holds its token; `reader` when a signed-in person kept it. */
export interface ShareLinkGrant {
  readonly kind: 'share_link';
  readonly link: ShareLink;
  readonly reader: Id<'user'> | null;
}

export type Grant = OwnerGrant | PermissionGrant | ShareLinkGrant;

/** A grant the deciding code made; see the top of this file. */
export type Authorized<G extends Grant = Grant> = G & { readonly [authorized]: true };

const minted = new WeakSet<object>();

/** Makes a grant authorized. Only for the code that decided it; never exported from the package. */
export function mint<G extends Grant>(grant: G): Authorized<G> {
  const copy = Object.freeze({ ...grant } as G);
  minted.add(copy);
  return copy as Authorized<G>;
}

/** Whether a value is a grant minted here, rather than an object shaped like one. */
export function isAuthorized(grant: unknown): grant is Authorized {
  return typeof grant === 'object' && grant !== null && minted.has(grant);
}

/**
 * A person's own data, for code acting for them on it (such as an admin
 * checking a connector on their own account). `principal` is who is signed
 * in; asking for someone else's data this way is a mistake in the caller.
 */
export function ownerGrant(
  principal: { userId: Id<'user'> },
  ownerId: Id<'user'> = principal.userId,
): Authorized<OwnerGrant> {
  if (principal.userId !== ownerId)
    throw new Error('ownerGrant is for the signed-in person’s own data');
  return mint({ kind: 'owner', ownerId });
}

/** The owner whose accounts a grant runs on. */
export function ownerOf(grant: Grant): Id<'user'> {
  return grant.kind === 'owner'
    ? grant.ownerId
    : grant.kind === 'permission'
      ? grant.permission.ownerId
      : grant.link.ownerId;
}

/**
 * The person whose assistant runs under a grant: the permission's holder,
 * the person who kept a link, or the owner. Null for a link read by token.
 */
export function holderOf(grant: Grant): Id<'user'> | null {
  return grant.kind === 'owner'
    ? grant.ownerId
    : grant.kind === 'permission'
      ? grant.permission.holderId
      : grant.reader;
}

/** The owner's choices a grant runs with; none (every part, each option's default) for the owner's own. */
export function termsOf(grant: Grant): PermissionTerms | undefined {
  return grant.kind === 'owner'
    ? undefined
    : grant.kind === 'permission'
      ? grant.permission.terms
      : grant.link.terms;
}

/** The accounts a grant may run on; null for every account the owner has. */
export function grantAccounts(grant: Grant): readonly Id<'connection'>[] | null {
  return grant.kind === 'owner'
    ? null
    : grant.kind === 'permission'
      ? grant.accounts
      : grant.link.connectionId
        ? [grant.link.connectionId]
        : [];
}

/** The permission a grant is, for the access log and kept reads. */
export function permissionIdOf(grant: Grant): Id<'permission'> | null {
  return grant.kind === 'permission' ? grant.permission.id : null;
}

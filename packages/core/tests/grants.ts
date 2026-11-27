/** Grants for tests, made as the deciding code makes them. */
import type { Id, Permission, Storage } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { mint, ownerGrant, type Authorized, type PermissionGrant } from '../src/grant.ts';

/** The person's own data. */
export const own = (ownerId: string) => ownerGrant({ userId: idOf('user', ownerId) });

/** A permission as a store would hold one, approved, with the fields a test names. */
export function permissionRow(fields: Partial<Permission> & { id: string }): Permission {
  const at = new Date('2026-10-17T00:00:00Z');
  return {
    ownerId: idOf('user', 'owner'),
    holderId: idOf('user', 'owner'),
    capability: 'test.items',
    terms: {},
    termsKey: 'k',
    purpose: 'a test',
    requestedBy: null,
    status: 'approved',
    requestExpiresAt: at,
    askedUntil: null,
    once: false,
    validUntil: null,
    connectionIds: [],
    uses: 0,
    lastUsedAt: null,
    createdAt: at,
    decidedAt: at,
    decisionNote: null,
    endedAt: null,
    endedBy: null,
    revokeReason: null,
    ...fields,
  };
}

/** A permission grant over `permission`, on `accounts` (its own when left out). */
export function underPermission(
  permission: Permission,
  accounts: readonly Id<'connection'>[] = permission.connectionIds,
): Authorized<PermissionGrant> {
  return mint({ kind: 'permission', permission, accounts });
}

/**
 * Sets one of the holder's agents on someone else's permission as the client
 * API's older route does (D187): on everything that person shares with them
 * of the permission's kind of data.
 */
export async function setAgentOn(
  storage: Storage,
  permissionId: Id<'permission'> | string,
  clientId: string,
  state: 'allowed' | 'ask' | 'blocked',
  kind: string,
  now: Date,
): Promise<void> {
  const permission = (await storage.system.permissions.get(idOf('permission', permissionId)))!;
  await storage.system.permissions.setSharedAccess(
    { userId: permission.holderId, clientId, ownerId: permission.ownerId, kind },
    state,
    now,
  );
}

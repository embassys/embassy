/**
 * Whether the holder's assistant may still use a permission, asked on every
 * path: not disconnected, not blocked, on
 * accounts it is allowed, under a permission that is live and still covers
 * the inputs. Reads only; nothing is used or changed here.
 */
import type { Capability } from '@embassys/connector-sdk';
import type {
  Action,
  AssistantState,
  Execution,
  OwnAccess,
  Permission,
  Id,
  SharedAccess,
} from '@embassys/storage';
import { AccessError } from '../errors.ts';
import { callTerms, covers } from './policy/rules.ts';
import type { Clock } from './shared.ts';
import type {
  AccountName,
  CallOutcome,
  Caller,
  OwnLeftOut,
  Person,
  PermissionsOptions,
} from './types.ts';

/** Who checks what an assistant gets before it gets it: this person, then the owner when `thenOwner`. */
export type Checks = { reviewerId: Id<'user'>; thenOwner: boolean } | null;

/**
 * How one of the holder's assistants stands on one permission, where it is
 * not plain Allowed on every account: on someone else's permission, the
 * holder's setting for it there; on their own data (D187), what their
 * settings on each kind of data on each account come to for this
 * permission's accounts.
 */
export interface Limit {
  state: AssistantState;
  /** The only accounts it may use; null for every account the permission covers. */
  connectionIds: Id<'connection'>[] | null;
  /** On one's own data: the accounts a use touching waits for the holder, and those left out. */
  own?: { ask: Id<'connection'>[]; blocked: Id<'connection'>[] };
}

/**
 * Whether a permission covers any of its owner's accounts. One that covers
 * none (moved from another server before its owner connected the account
 * again) cannot run for anyone: it does not count as covering a call, so the
 * owner is asked again, and it is never taken for the holder having blocked
 * their assistant.
 */
export function coversAnAccount(permission: Permission): boolean {
  return permission.connectionIds.length > 0;
}

/**
 * One of someone else's permissions' limit for the holder's assistant from
 * their setting on what that person shares of this kind of data (D187);
 * undefined when Allowed.
 */
export function sharedLimit(
  permission: Permission,
  kind: string,
  settings: readonly SharedAccess[],
): Limit | undefined {
  const state = settings.find((s) => s.ownerId === permission.ownerId && s.kind === kind)?.state;
  return state ? { state, connectionIds: null } : undefined;
}

/** Why a follow-up is refused: blocked on the permission, on one's own accounts (D187), or disconnected. */
export type Refusal = 'assistant_blocked' | 'own_agent_blocked' | 'credential_inactive';

/**
 * One own permission's limit for an assistant from the holder's settings on
 * their own data (D187), for a permission of this kind of data; undefined
 * when every account it covers is Allowed.
 */
export function ownLimit(
  permission: Permission,
  kind: string,
  settings: readonly OwnAccess[],
): Limit | undefined {
  const stateOn = (id: Id<'connection'>) =>
    settings.find((s) => s.connectionId === id && s.kind === kind)?.state ?? 'allowed';
  const ask = permission.connectionIds.filter((id) => stateOn(id) === 'ask');
  const blocked = permission.connectionIds.filter((id) => stateOn(id) === 'blocked');
  if (!ask.length && !blocked.length) return undefined;
  const open = permission.connectionIds.filter((id) => !blocked.includes(id));
  const own = { ask, blocked };
  if (!open.length) return { state: 'blocked', connectionIds: null, own };
  return {
    state: ask.length ? 'ask' : 'allowed',
    connectionIds: blocked.length ? open : null,
    own,
  };
}

export class Gate {
  private readonly options: Pick<
    PermissionsOptions,
    'store' | 'access' | 'connections' | 'assistantActive'
  >;
  private readonly clock: Clock;

  constructor(
    options: Pick<PermissionsOptions, 'store' | 'access' | 'connections' | 'assistantActive'>,
    clock: Clock,
  ) {
    this.options = options;
    this.clock = clock;
  }

  /**
   * This assistant's limit on each of these permissions, where it is not
   * plain Allowed (D187): on someone else's permission, the holder's setting
   * on what that person shares of its kind of data; on their own data, what
   * their settings on each kind of data on each account come to. What was
   * stored on a permission itself before no longer applies.
   */
  async limits(permissions: Permission[], clientId: string): Promise<Map<string, Limit>> {
    const { store } = this.options;
    const found = new Map<string, Limit>();
    const own = new Map<Id<'user'>, Promise<OwnAccess[]>>();
    const shared = new Map<Id<'user'>, Promise<SharedAccess[]>>();
    for (const p of permissions) {
      const kind = this.kindOf(p.capability);
      if (!kind) continue;
      let limit: Limit | undefined;
      if (p.ownerId === p.holderId) {
        if (!own.has(p.holderId)) own.set(p.holderId, store.ownAccess(p.holderId, clientId));
        limit = ownLimit(p, kind, await own.get(p.holderId)!);
      } else {
        if (!shared.has(p.holderId))
          shared.set(p.holderId, store.sharedAccess(p.holderId, clientId));
        limit = sharedLimit(p, kind, await shared.get(p.holderId)!);
      }
      if (limit) found.set(p.id, limit);
    }
    return found;
  }

  /** The kind of data a capability reads or writes; null for one no connector serves now. */
  kindOf(capabilityId: string): string | null {
    try {
      return this.options.access.capability(capabilityId).kind;
    } catch {
      return null;
    }
  }

  /** These of the owner's accounts by their labels, for telling the assistant which were left out. */
  async names(permission: Permission, ids: Id<'connection'>[]): Promise<AccountName[]> {
    if (!ids.length) return [];
    const serving = await this.options.connections.serving(
      permission.ownerId,
      permission.capability,
      { includeInactive: true },
    );
    return ids.map((id) => ({
      id,
      label: serving.find((c) => c.id === id)?.label ?? 'an account',
    }));
  }

  /**
   * The accounts an assistant may use on a permission for a call: all it
   * covers, those the holder allowed it on, or on their own data those not
   * Blocked (D187); and whether the call waits for the holder first (Ask
   * me, or on their own data a use touching an account set to Ask me
   * first). Null when that leaves none, or the call names one of the others
   * (`assistant_blocked`).
   */
  async accountsFor(
    permission: Permission,
    limit: Limit | undefined,
    account: string | undefined,
  ): Promise<{ accounts: Id<'connection'>[]; ask: boolean } | null> {
    if (limit?.state === 'blocked') return null;
    const selected = limit?.connectionIds ?? null;
    const chosen = selected
      ? permission.connectionIds.filter((id) => selected.includes(id))
      : permission.connectionIds;
    if (chosen.length === 0) return null;
    let named: Id<'connection'> | undefined;
    if (account && (selected || limit?.own)) {
      const wanted = account.trim().toLowerCase();
      named = (
        await this.options.connections.serving(permission.ownerId, permission.capability, {
          includeInactive: true,
        })
      ).find((c) => c.id === account || c.label.toLowerCase() === wanted)?.id;
      if (named && permission.connectionIds.includes(named) && !chosen.includes(named)) return null;
    }
    const own = limit?.own;
    if (!own) return { accounts: chosen, ask: limit?.state === 'ask' };
    // A use touching an account set to Ask me first waits; naming another does not.
    const touched = named && chosen.includes(named) ? [named] : chosen;
    return { accounts: chosen, ask: touched.some((id) => own.ask.includes(id)) };
  }

  /**
   * Whether the holder's assistant may still use a permission on a path that
   * follows an earlier call, checked on every path as on the first call:
   * refused once the holder disconnected it (`credential_inactive`) or
   * blocked it on the permission (`assistant_blocked`), or on their own data
   * blocked it on every account, or on one of `accounts`, those the use
   * touched (`own_agent_blocked`, D187). Otherwise who checks
   * what it gets now: the holder first on Ask me,
   * then the owner where they check each result; null when it is released at
   * once.
   */
  async assistantOn(
    permission: Permission,
    caller: Caller,
    accounts?: Id<'connection'>[],
  ): Promise<{ refused: Refusal; own?: AccountName[] } | { checks: Checks }> {
    const { assistantActive } = this.options;
    if (assistantActive && !(await assistantActive(caller.userId, caller.clientId)))
      return { refused: 'credential_inactive' };
    const limit = (await this.limits([permission], caller.clientId)).get(permission.id);
    const own = limit?.own;
    // On one's own data, refused when what it read touched an account now
    // Blocked (D187), else waiting for them when it touched one set to Ask me first.
    const left = own?.blocked.filter((id) => !accounts || accounts.includes(id)) ?? [];
    if (own && (limit?.state === 'blocked' || (accounts && left.length)))
      return { refused: 'own_agent_blocked', own: await this.names(permission, left) };
    if (limit?.state === 'blocked') return { refused: 'assistant_blocked' };
    const ownerChecks = permission.terms.before_release === true;
    const asks = own
      ? own.ask.some((id) => !accounts || accounts.includes(id))
      : limit?.state === 'ask';
    if (asks)
      return {
        checks: {
          reviewerId: caller.userId,
          thenOwner: ownerChecks && caller.userId !== permission.ownerId,
        },
      };
    return { checks: ownerChecks ? { reviewerId: permission.ownerId, thenOwner: false } : null };
  }

  /** The permission, when it is still live and covers these inputs, without using it again. */
  async still(
    permissionId: Id<'permission'>,
    ownerId: Id<'user'>,
    caller: Caller,
    capability: Capability<unknown>,
    input: Record<string, unknown>,
  ): Promise<Permission | null> {
    const live = await this.options.store.live(
      { ownerId, holderId: caller.userId, capability: capability.id },
      this.clock.now(),
    );
    const permission = live.find((p) => p.id === permissionId);
    if (!permission) return null;
    const call = await callTerms(capability, input, this.clock.now());
    return covers(capability.approval.rule, permission, call) ? permission : null;
  }

  /**
   * A live permission for this capability on which the holder blocked this
   * assistant: asking again would put the owner to a decision the holder
   * made for them.
   */
  async blockedOnSame(
    ownerId: Id<'user'>,
    caller: Caller,
    capabilityId: string,
  ): Promise<{ permission: Permission; own?: OwnLeftOut } | null> {
    const live = await this.options.store.live(
      { ownerId, holderId: caller.userId, capability: capabilityId },
      this.clock.now(),
    );
    const limits = await this.limits(live, caller.clientId);
    const permission = live.find((p) => limits.get(p.id)?.state === 'blocked');
    return permission ? this.blocked(permission, limits.get(permission.id)) : null;
  }

  /**
   * A permission this assistant may not use for a call, as the call answers
   * it: on one's own data, with the accounts left out (D187).
   */
  async blocked(
    permission: Permission,
    limit: Limit | undefined,
  ): Promise<{ permission: Permission; own?: OwnLeftOut }> {
    if (!limit?.own) return { permission };
    return {
      permission,
      own: { blocked: await this.names(permission, limit.own.blocked) },
    };
  }

  /** A follow-up the holder no longer lets this assistant make, as the call answers it. */
  refusedOutcome(
    refused: { reason: Refusal; own?: AccountName[] | undefined },
    owner: Person,
    request: Permission,
  ): CallOutcome {
    if (refused.reason === 'assistant_blocked')
      return { status: 'assistant_blocked', owner, request };
    if (refused.reason === 'own_agent_blocked')
      return { status: 'assistant_blocked', owner, request, own: { blocked: refused.own ?? [] } };
    throw new AccessError(refused.reason, 'the holder disconnected this assistant');
  }

  /**
   * Whether the caller's assistant may still hear how a read or write it
   * started goes (`execution.updated`), checked again as a call is but
   * without charging a use: the assistant
   * still on the permission, the permission still live (and covering a kept
   * read's inputs), and a kept read's accounts still active. A write held
   * with its request is followed while the request waits.
   */
  async follows(caller: Caller, run: { read: Execution } | { write: Action }): Promise<boolean> {
    const { store, access } = this.options;
    const row = 'read' in run ? run.read : run.write;
    if (!row.permissionId) return true;
    const request = await store.get(row.permissionId);
    if (!request || request.holderId !== caller.userId || request.ownerId !== row.ownerId)
      return false;
    if ('refused' in (await this.assistantOn(request, caller))) return false;
    if ('write' in run && request.status === 'pending')
      return request.requestExpiresAt > this.clock.now();
    let capability: Capability<unknown>;
    try {
      capability = access.capability(row.capability);
    } catch {
      return false;
    }
    if ('read' in run && run.read.kept)
      return (
        (await this.still(request.id, row.ownerId, caller, capability, run.read.kept.input)) !==
          null && (await access.reachable(run.read))
      );
    const live = await store.live(
      { ownerId: row.ownerId, holderId: caller.userId, capability: capability.id },
      this.clock.now(),
    );
    return live.some((p) => p.id === request.id);
  }
}

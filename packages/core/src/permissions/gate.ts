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
  AutoDecision,
  Execution,
  Permission,
  Id,
  ToolSetting,
} from '@embassys/storage';
import { AccessError } from '../errors.ts';
import { callTerms, covers, requestInput } from './policy/rules.ts';
import type { Clock } from './shared.ts';
import { stateOf, toolFor, type Tool } from './tools.ts';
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
 * How one of the holder's assistants stands on one of their own
 * permissions, where it is not plain Allowed on every account: what their
 * settings for the tool the call is (D263) come to on its accounts.
 */
export interface Limit {
  /** Allowed, Ask each time or Blocked: Auto comes to Allowed or Ask each time for the call (D264). */
  state: Exclude<AssistantState, 'auto'>;
  /** The only accounts it may use; null for every account the permission covers. */
  connectionIds: Id<'connection'>[] | null;
  /** The accounts a use touching waits for the holder, and those left out, for this tool. */
  own?: { ask: Id<'connection'>[]; blocked: Id<'connection'>[]; tool: Tool };
  /** What Auto decided for the call, where the tool is set to Auto on any of its accounts (D264). */
  auto?: AutoDecision;
}

/**
 * Decides a call of a tool set to Auto on these of a permission's accounts
 * (D264), once per call however often it is asked. Left out, Auto asks.
 */
export type AutoSource = (
  permission: Permission,
  tool: Tool,
  connectionIds: Id<'connection'>[],
) => Promise<AutoDecision>;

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

/** Why a follow-up is refused: blocked on one's own accounts (D263), or disconnected. */
export type Refusal = 'assistant_blocked' | 'own_agent_blocked' | 'credential_inactive';

/**
 * One own permission's limit for an agent from its person's settings for
 * this tool (D263): undefined when it is Allowed on every account the
 * permission covers.
 */
export function ownLimit(
  permission: Permission,
  tool: Tool,
  settings: readonly ToolSetting[],
  clientId: string,
  auto?: AutoDecision,
): Limit | undefined {
  // The person approved this call before it ran (D267): it does not ask again.
  const approvedFirst = permission.terms.each_time === true;
  // Auto is Allowed for a call it approved, and Ask each time for any other (D264).
  const stateOn = (id: Id<'connection'>) => {
    const state = stateOf(settings, clientId, id, tool);
    const decided = state === 'auto' ? (auto?.approved ? 'allowed' : 'ask') : state;
    return decided === 'ask' && approvedFirst ? 'allowed' : decided;
  };
  const ask = permission.connectionIds.filter((id) => stateOn(id) === 'ask');
  const blocked = permission.connectionIds.filter((id) => stateOn(id) === 'blocked');
  const decided = auto ? { auto } : {};
  if (!ask.length && !blocked.length)
    return auto ? { state: 'allowed', connectionIds: null, ...decided } : undefined;
  const open = permission.connectionIds.filter((id) => !blocked.includes(id));
  const own = { ask, blocked, tool };
  if (!open.length) return { state: 'blocked', connectionIds: null, own, ...decided };
  return {
    state: ask.length ? 'ask' : 'allowed',
    connectionIds: blocked.length ? open : null,
    own,
    ...decided,
  };
}

/** The accounts of a permission on which an agent's tool is set to Auto (D264). */
export function autoAccounts(
  permission: Permission,
  tool: Tool,
  settings: readonly ToolSetting[],
  clientId: string,
): Id<'connection'>[] {
  return permission.connectionIds.filter((id) => stateOf(settings, clientId, id, tool) === 'auto');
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
   * This agent's limit on each of these permissions, where it is not plain
   * Allowed: on its person's own data, what their settings for the tool
   * the call is come to on its accounts (D263). The tool is read from
   * `input`, the call's, or else from what each permission was approved
   * for. Someone else's permission has none: it alone decides.
   */
  async limits(
    permissions: Permission[],
    clientId: string,
    input?: Record<string, unknown>,
    auto?: AutoSource,
  ): Promise<Map<string, Limit>> {
    const { store } = this.options;
    const found = new Map<string, Limit>();
    const settings = new Map<Id<'user'>, Promise<ToolSetting[]>>();
    for (const p of permissions) {
      if (p.ownerId !== p.holderId) continue;
      const capability = this.capabilityOf(p.capability);
      if (!capability) continue;
      const tool = toolFor(capability, input ?? requestInput(capability, p.terms));
      if (!settings.has(p.holderId))
        settings.set(p.holderId, store.toolSettings(p.holderId, clientId));
      const theirs = await settings.get(p.holderId)!;
      // Auto decides only a call that reaches an account set to it, and only where the call is
      // decided; never one the person approved before it ran (D267).
      const onAuto = p.terms.each_time === true ? [] : autoAccounts(p, tool, theirs, clientId);
      const decision = onAuto.length && auto ? await auto(p, tool, onAuto) : undefined;
      const limit = ownLimit(p, tool, theirs, clientId, decision);
      if (limit) found.set(p.id, limit);
    }
    return found;
  }

  /** A capability a connector serves now; null for one none does. */
  capabilityOf(capabilityId: string): Capability<unknown> | null {
    try {
      return this.options.access.capability(capabilityId);
    } catch {
      return null;
    }
  }

  /** The kind of data a capability reads or writes; null for one no connector serves now. */
  kindOf(capabilityId: string): string | null {
    return this.capabilityOf(capabilityId)?.kind ?? null;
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
   * covers, or on their own data those not Blocked for the tool (D263);
   * and whether the call waits for the holder first (on their own data, a
   * use touching an account set to Ask each time). Null when that leaves
   * none, or the call names one of the others (`assistant_blocked`).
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
    // A use touching an account set to Ask each time waits; naming another does not.
    const touched = named && chosen.includes(named) ? [named] : chosen;
    return { accounts: chosen, ask: touched.some((id) => own.ask.includes(id)) };
  }

  /**
   * Whether the holder's assistant may still use a permission on a path that
   * follows an earlier call, checked on every path as on the first call:
   * refused once the holder disconnected it (`credential_inactive`), or on
   * their own data once the tool is Blocked on every account, or on one of
   * `accounts`, those the use touched (`own_agent_blocked`, D263). The tool
   * is read from `input`, the call's, else from what the permission was
   * approved for. Otherwise who checks what it gets now: the holder first
   * where the tool is Ask each time, then the owner where they check each
   * result; null when it is released at once.
   */
  async assistantOn(
    permission: Permission,
    caller: Caller,
    accounts?: Id<'connection'>[],
    input?: Record<string, unknown>,
    auto?: AutoSource,
  ): Promise<{ refused: Refusal; own?: OwnLeftOut } | { checks: Checks }> {
    const { assistantActive } = this.options;
    if (assistantActive && !(await assistantActive(caller.userId, caller.clientId)))
      return { refused: 'credential_inactive' };
    const limit = (await this.limits([permission], caller.clientId, input, auto)).get(
      permission.id,
    );
    const own = limit?.own;
    // On one's own data, refused when what it read touched an account now
    // Blocked for the tool (D263), else waiting for them when it touched one set to Ask each time.
    const left = own?.blocked.filter((id) => !accounts || accounts.includes(id)) ?? [];
    if (own && (limit?.state === 'blocked' || (accounts && left.length)))
      return {
        refused: 'own_agent_blocked',
        own: { blocked: await this.names(permission, left), tool: own.tool.label },
      };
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
   * A live own permission for this capability whose tool, as this call
   * asks it, its person Blocked for this agent on every account (D263):
   * asking again would only make another it cannot use.
   */
  async blockedOnSame(
    ownerId: Id<'user'>,
    caller: Caller,
    capabilityId: string,
    input?: Record<string, unknown>,
  ): Promise<{ permission: Permission; own?: OwnLeftOut } | null> {
    const live = await this.options.store.live(
      { ownerId, holderId: caller.userId, capability: capabilityId },
      this.clock.now(),
    );
    const limits = await this.limits(live, caller.clientId, input);
    const permission = live.find((p) => limits.get(p.id)?.state === 'blocked');
    return permission ? this.blocked(permission, limits.get(permission.id)) : null;
  }

  /**
   * A permission this assistant may not use for a call, as the call answers
   * it: on one's own data, with the tool and the accounts left out (D263).
   */
  async blocked(
    permission: Permission,
    limit: Limit | undefined,
  ): Promise<{ permission: Permission; own?: OwnLeftOut }> {
    if (!limit?.own) return { permission };
    return {
      permission,
      own: {
        blocked: await this.names(permission, limit.own.blocked),
        tool: limit.own.tool.label,
      },
    };
  }

  /** A follow-up the holder no longer lets this assistant make, as the call answers it. */
  refusedOutcome(
    refused: { reason: Refusal; own?: OwnLeftOut | undefined },
    owner: Person,
    request: Permission,
  ): CallOutcome {
    if (refused.reason === 'assistant_blocked')
      return { status: 'assistant_blocked', owner, request };
    if (refused.reason === 'own_agent_blocked')
      return { status: 'assistant_blocked', owner, request, own: refused.own ?? { blocked: [] } };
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

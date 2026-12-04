/**
 * A tool call, decided: run at once under a live permission that covers it,
 * follow an earlier request, read through a saved share link, or ask the
 * owner and wait briefly for the answer. Writes go to `./write-reviews.ts`.
 */
import { unlockOf } from '../account-locks.ts';
import type { Capability } from '@embassys/connector-sdk';
import {
  isId,
  type AutoDecision,
  type Execution,
  type Id,
  type Permission,
} from '@embassys/storage';
import { isWaiting, type RunResult, type RunWaiting } from '../access.ts';
import { canonical, digest } from '../canonical.ts';
import { backoffMs } from '../decisions.ts';
import { AccessError } from '../errors.ts';
import { mint } from '../grant.ts';
import { autoFor } from './auto.ts';
import { coversAnAccount, type AutoSource, type Gate } from './gate.ts';
import { keptGrant, type KeptReads } from './kept-reads.ts';
import { callTerms, covers, requestInput, type CallTerms } from './policy/rules.ts';
import { listedAt, pick, statusOf } from './policy/terms.ts';
import type { Requests } from './requests.ts';
import { purposeOf, type Clock } from './shared.ts';
import {
  OWN_APPROVAL_NOTE,
  type AccountName,
  type CallOutcome,
  type CallRequest,
  type Caller,
  type OwnLeftOut,
  type Person,
  type PermissionsOptions,
} from './types.ts';
import type { WriteReviews } from './write-reviews.ts';

type Needs = Pick<
  PermissionsOptions,
  'store' | 'executions' | 'access' | 'people' | 'devices' | 'links' | 'assistantActive' | 'auto'
>;

/**
 * Whether a permission lets a read run as asked outside the owner's search
 * window (D249): the owner approved it by hand, never automatically for
 * their own assistant, and what they approved names its own time.
 */
export function carriesOutside(capability: Capability<unknown>, permission: Permission): boolean {
  if (permission.ownerId === permission.holderId && permission.decisionNote === OWN_APPROVAL_NOTE)
    return false;
  return capability.window?.bounds(requestInput(capability, permission.terms)) != null;
}

/** What a run under a permission came to, as the call answers it; `request` is what it waits on. */
function ran(
  owner: Person,
  permission: Permission,
  request: Permission,
  result: RunResult | RunWaiting,
): CallOutcome {
  // On the owner's device, which has not answered yet: its handle follows the ask (D19).
  if (isWaiting(result))
    return { status: 'waiting', owner, request, created: false, handle: result.handle };
  return { status: 'succeeded', owner, result, permission };
}

export class Broker {
  private readonly options: Needs;
  private readonly gate: Gate;
  private readonly kept: KeptReads;
  private readonly requests: Requests;
  private readonly writes: WriteReviews;
  private readonly clock: Clock;

  constructor(
    options: Needs,
    parts: { gate: Gate; kept: KeptReads; requests: Requests; writes: WriteReviews },
    clock: Clock,
  ) {
    this.options = options;
    this.gate = parts.gate;
    this.kept = parts.kept;
    this.requests = parts.requests;
    this.writes = parts.writes;
    this.clock = clock;
  }

  private now(): Date {
    return this.clock.now();
  }

  /** Runs a call, or asks the owner and waits; see `../permissions.ts`. */
  async call(request: CallRequest): Promise<CallOutcome> {
    const { access, people, assistantActive } = this.options;
    const { requests } = this;
    // A disconnected assistant is refused on every call, as on every follow-up.
    if (assistantActive && !(await assistantActive(request.caller.userId, request.caller.clientId)))
      throw new AccessError('credential_inactive', 'the holder disconnected this assistant');
    const capability = access.capability(request.capability);
    const target = request.target?.trim() || undefined;
    const linked = target === undefined ? null : await this.linked(request, target, capability);
    if (linked) return linked;
    const owner =
      target === undefined
        ? await people.get(request.caller.userId)
        : ((await people.find(target, request.caller.userId)) ??
          (await people.unknownEmail?.(target, request.caller.userId)) ??
          null);
    if (!owner) throw new AccessError('target_not_found', target ?? 'the signed-in person');
    const caller = request.caller;

    const opens = capability.keep?.details ? capability.keep.opens : undefined;
    if (opens && this.options.executions && typeof request.input[opens] === 'string')
      return this.openListed(request, capability, owner, opens);

    const fingerprint = await this.fingerprint(capability, request);
    if (capability.effect === 'write') return this.writes.submit(request, capability, owner);
    const purpose = purposeOf(request);

    // A read naming its own time outside the owner's search window (D249)
    // runs as asked only under a permission approved by hand for that time.
    const outside = await access.outsideWindow(owner.id, capability.id, request.input, {
      account: request.account,
    });
    const run = (
      permission: Permission,
      input: Record<string, unknown>,
      review = false,
      accounts: Id<'connection'>[] = permission.connectionIds,
      decided?: AutoDecision,
    ) =>
      access.attempt(mint({ kind: 'permission', permission, accounts }), {
        actor: caller.clientId,
        capability: capability.id,
        input,
        account: request.account,
        signal: request.signal,
        unlock: unlockOf(caller),
        keep: {
          clientId: caller.clientId,
          fingerprint,
          until: permission.validUntil ?? null,
          review,
          ...(purpose ? { purpose } : {}),
        },
        ownerChecks: permission.terms.before_release === true,
        outsideApproved: outside && carriesOutside(capability, permission),
        ...(decided ? { auto: decided } : {}),
      });

    const call = await callTerms(capability, request.input, this.now());
    const auto = autoFor(this.options.auto, request, owner.id, capability, call.input, call.key);
    const matched = async (): Promise<CallOutcome | null> => {
      const found = await this.match(
        owner.id,
        caller,
        capability,
        call,
        fingerprint,
        request.account,
        outside,
        auto,
      );
      if (!found) return null;
      if ('blocked' in found)
        return {
          status: 'assistant_blocked',
          owner,
          request: found.blocked.permission,
          ...(found.blocked.own ? { own: found.blocked.own } : {}),
        };
      const { permission, accounts } = found;
      if (found.held) return this.kept.heldRead(found.held, permission, owner, request.signal);
      // Checked before the assistant gets it: by the holder first (Ask me),
      // and by the owner where they approve each one (`before_release`).
      const checked = found.ask || permission.terms.before_release === true;
      if (!checked) {
        const outcome = ran(
          owner,
          permission,
          permission,
          await run(permission, call.input, false, accounts, found.auto),
        );
        // Your own accounts you Blocked this assistant on, which it did not read (D187).
        return outcome.status === 'succeeded' && found.leftOut.length
          ? { ...outcome, leftOut: found.leftOut }
          : outcome;
      }
      // Your own read that your setting for the tool holds for you asks you
      // before anything is read (D267); a phone, which shows you what it would
      // answer before it goes, holds it as before (D54).
      if (
        found.ask &&
        owner.id === caller.userId &&
        permission.terms.before_release !== true &&
        (await requests.asksFirst(owner.id, capability.id, accounts))
      ) {
        const { permission: asked, created } = await requests.askEachTime(
          request,
          capability,
          owner,
          call,
          accounts,
          found.auto && !found.auto.approved ? found.auto : undefined,
        );
        if (created) await requests.tell(asked, owner, caller.userId);
        return { status: 'waiting', owner, request: asked, created };
      }
      const outcome = ran(
        owner,
        permission,
        permission,
        await run(permission, call.input, found.ask, accounts, found.auto),
      );
      // Waiting on the owner's phone, or checked on it already (D54).
      if (outcome.status !== 'succeeded' || outcome.result.checked) return outcome;
      const result = outcome.result;
      if (!result.execution) throw new AccessError('result_unavailable', capability.id);
      return {
        status: 'pending_review',
        owner,
        request: permission,
        execution: result.execution,
        created: true,
        checkedBy: found.ask || owner.id === caller.userId ? 'holder' : 'owner',
      };
    };

    if (request.requestId) {
      const asked = await this.options.devices?.named(request.requestId);
      if (asked) {
        const followed = await requests.followedAsk(asked.ask, caller, owner, capability);
        const permission = await this.gate.still(
          followed.id,
          owner.id,
          caller,
          capability,
          call.input,
        );
        if (!permission) return { status: 'permission_inactive', owner, request: followed };
        return ran(
          owner,
          permission,
          followed,
          await access.attempt(
            mint({ kind: 'permission', permission, accounts: [asked.ask.connectionId] }),
            {
              actor: caller.clientId,
              capability: capability.id,
              input: call.input,
              signal: request.signal,
              unlock: unlockOf(caller),
              device: { handle: request.requestId },
              ownerChecks: permission.terms.before_release === true,
              outsideApproved: outside && carriesOutside(capability, permission),
            },
          ),
        );
      }
      // A request's ID is a UUID; anything else is a device's handle that no longer opens.
      if (!isId('permission', request.requestId))
        throw new AccessError('not_found', 'no request of yours has that request_id');
      const followed = await requests.followed(request.requestId, caller, owner, capability);
      const status = statusOf(followed, this.now());
      if (status === 'pending')
        return { status: 'waiting', owner, request: followed, created: false };
      if (status === 'denied') return { status: 'declined', owner, request: followed };
      if (status === 'withdrawn' || status === 'expired')
        return { status, owner, request: followed };
      const kept = await this.keptFor(followed, caller, owner, capability, fingerprint, request);
      if (kept) return kept;
      return (await matched()) ?? { status: 'permission_inactive', owner, request: followed };
    }

    const done = await matched();
    if (done) return done;

    requests.connectable(capability);
    // Never a new request when the holder blocked this assistant on this already.
    const blocked = await this.gate.blockedOnSame(owner.id, caller, capability.id);
    if (blocked)
      return {
        status: 'assistant_blocked',
        owner,
        request: blocked.permission,
        ...(blocked.own ? { own: blocked.own } : {}),
      };
    const { permission: asked, created } = await requests.ask(request, capability, owner, call);
    // Outside the window, your own assistant's read waits for you too (D249).
    if (!outside && (await requests.approveOwn(asked, capability)))
      return (await matched()) ?? { status: 'waiting', owner, request: asked, created };
    const beyond = outside ? { outsideWindow: true } : {};
    if (!created) return { status: 'waiting', owner, request: asked, created: false, ...beyond };
    await requests.tell(asked, owner, caller.userId);
    // Your own waits on you: answered at once with where to approve it (D42).
    if (asked.ownerId === asked.holderId)
      return { status: 'waiting', owner, request: asked, created: true, ...beyond };
    const waited = await this.wait(asked, owner, caller, matched, request.signal);
    return waited.status === 'waiting' ? { ...waited, ...beyond } : waited;
  }

  /**
   * A call whose target names one of the caller's saved share links: read
   * through it, exactly as its owner set it. Null
   * when the target names none. A name that is both someone's nickname or
   * username and a saved link's, or several saved links', is ambiguous.
   */
  private async linked(
    request: CallRequest,
    target: string,
    capability: Capability<unknown>,
  ): Promise<CallOutcome | null> {
    const { links, people } = this.options;
    if (!links) return null;
    const found = await links.targets(request.caller.userId, target);
    if (found.length === 0) return null;
    const named = !target.startsWith('link:') && !target.includes('#');
    if (found.length > 1 || (named && (await people.find(target, request.caller.userId)) !== null))
      throw new AccessError('target_ambiguous', 'ask the user which one they mean');
    if (capability.effect === 'write' || request.account || request.requestId)
      throw new AccessError(
        'share_link_read_only',
        'a share link only reads, exactly as it was set',
      );
    const { owner, result } = await links.readSaved(
      request.caller,
      found[0]!,
      capability.id,
      request.input,
      request.signal,
    );
    return { status: 'succeeded', owner, result, permission: null };
  }

  /**
   * Opens the record a call names by ID (`keep.opens`), such as a document:
   * from the newest kept read of the caller's assistant
   * that lists it, without asking or using a permission again; otherwise from
   * the read run, or followed, without that field, which asks and uses the
   * permission as any read does. A record that read does not list is refused.
   */
  private async openListed(
    request: CallRequest,
    capability: Capability<unknown>,
    owner: Person,
    field: string,
  ): Promise<CallOutcome> {
    const executions = this.options.executions!;
    const id = request.input[field] as string;
    const options = { signal: request.signal };
    if (!request.requestId) {
      const reads = await executions.recent({
        ownerId: owner.id,
        holderId: request.caller.userId,
        clientId: request.caller.clientId,
        capability: capability.id,
        at: this.now(),
        limit: 50,
      });
      for (const read of reads) {
        const index = listedAt(read, id);
        if (index !== null)
          return (await this.kept.details(request.caller, read.id, index, options)).outcome;
      }
    }
    const { [field]: _, ...listing } = request.input;
    const outcome = await this.call({ ...request, input: listing });
    if (outcome.status !== 'succeeded' || !outcome.result.execution) return outcome;
    const read = await executions.get(outcome.result.execution.id);
    const index = read ? listedAt(read, id) : null;
    if (index === null) throw new AccessError('not_listed', field);
    return (await this.kept.details(request.caller, read!.id, index, options)).outcome;
  }

  /** Equal for calls asking the same read: the capability, inputs and account. */
  private fingerprint(capability: Capability<unknown>, request: CallRequest): Promise<string> {
    return digest(
      `${capability.id}\n${canonical({ input: request.input, account: request.account ?? null })}`,
    );
  }

  /**
   * The read a followed request already ran for these inputs, so following
   * it does not run it twice: read again by ID under the same permission, without using it
   * again, or `result_expired` once it is no longer kept. Null when the
   * request ran no such read, or for a further page, which reads anew.
   */
  private async keptFor(
    followed: Permission,
    caller: Caller,
    owner: Person,
    capability: Capability<unknown>,
    fingerprint: string,
    request: CallRequest,
  ): Promise<CallOutcome | null> {
    const { executions, access } = this.options;
    const cursor = capability.list?.cursor?.input;
    if (!executions || !capability.keep) return null;
    if (cursor && typeof request.input[cursor] === 'string') return null;
    const execution = await executions.latest({
      permissionId: followed.id,
      holderId: caller.userId,
      clientId: caller.clientId,
      capability: capability.id,
      fingerprint,
    });
    if (!execution) return null;
    const gate = await this.gate.assistantOn(
      followed,
      caller,
      execution.kept?.parts.map((part) => part.connectionId),
      execution.kept?.input,
    );
    if ('refused' in gate)
      return this.gate.refusedOutcome({ reason: gate.refused, own: gate.own }, owner, followed);
    if (!execution.kept || execution.expiresAt <= this.now())
      return { status: 'result_expired', owner, request: followed };
    if (execution.review === 'pending' || execution.review === 'rejected')
      return this.kept.heldRead(execution, followed, owner, request.signal, unlockOf(caller));
    const permission = await this.gate.still(
      execution.permissionId!,
      owner.id,
      caller,
      capability,
      execution.kept.input,
    );
    if (!permission) return { status: 'permission_inactive', owner, request: followed };
    try {
      return {
        status: 'succeeded',
        owner,
        result: await access.recall(
          keptGrant(execution, permission)!,
          execution,
          request.signal,
          unlockOf(caller),
        ),
        permission,
      };
    } catch (error) {
      if (error instanceof AccessError && error.reason === 'result_expired')
        return { status: 'result_expired', owner, request: followed };
      throw error;
    }
  }

  /**
   * Holds the call open briefly in case the owner answers now, checking after
   * 1, 2 and 4 seconds, then every 5, or when the deployment's `decisions`
   * wakes it (D135); at once `waiting` when the limiter refuses the hold.
   */
  private async wait(
    asked: Permission,
    owner: Person,
    caller: Caller,
    matched: () => Promise<CallOutcome | null>,
    signal: AbortSignal | undefined,
  ): Promise<CallOutcome> {
    const { store } = this.options;
    const { clock } = this;
    const deadline = clock.now().getTime() + clock.waitMs;
    let current = asked;
    if (clock.waitMs > 0 && !(await clock.mayHold(caller)))
      return { status: 'waiting', owner, request: current, created: true };
    for (let round = 0; clock.now().getTime() < deadline && !signal?.aborted; round++) {
      await clock.decisions.waitFor(asked.id, { pollMs: backoffMs(round), deadline, signal });
      current = (await store.get(asked.id)) ?? current;
      const status = statusOf(current, clock.now());
      if (status === 'pending') continue;
      if (status === 'approved')
        return (await matched()) ?? { status: 'waiting', owner, request: current, created: true };
      if (status === 'denied') return { status: 'declined', owner, request: current };
      if (status === 'withdrawn' || status === 'expired')
        return { status, owner, request: current };
      return { status: 'permission_inactive', owner, request: current };
    }
    return { status: 'waiting', owner, request: current, created: true };
  }

  /**
   * The live permission a call runs under, with its use counted; null when
   * none covers it. A permission the holder blocked this assistant on is
   * skipped, and when that leaves none the call is refused (`blocked`)
   * rather than asking the owner again. With `ask` (Ask me), the holder
   * confirms the read first; `held` is the read already held for these
   * inputs, which uses nothing again.
   */
  private async match(
    ownerId: Id<'user'>,
    caller: Caller,
    capability: Capability<unknown>,
    call: CallTerms,
    fingerprint: string,
    account?: string,
    outside = false,
    auto?: AutoSource,
  ): Promise<
    | {
        permission: Permission;
        ask: boolean;
        held: Execution | null;
        accounts: Id<'connection'>[];
        leftOut: AccountName[];
        /** What Auto decided, where the tool is set to it (D264). */
        auto?: AutoDecision | undefined;
      }
    | { blocked: { permission: Permission; own?: OwnLeftOut } }
    | null
  > {
    const { store, executions, access } = this.options;
    const rule = capability.approval.rule;
    const cursor = capability.list?.cursor?.input;
    // A further page of a one-time read still works; a new read does not.
    const continuing = cursor !== undefined && typeof call.input[cursor] === 'string';
    const live = (
      await store.live({ ownerId, holderId: caller.userId, capability: capability.id }, this.now())
    ).filter(
      (p) =>
        coversAnAccount(p) && covers(rule, p, call) && (!outside || carriesOutside(capability, p)),
    );
    const limits = await this.gate.limits(live, caller.clientId, undefined, auto);
    // Not one the holder blocked this assistant on, nor one whose accounts it
    // may not use; on your own data, only your accounts not Blocked for it (D187).
    const usable = new Map<Id<'permission'>, { accounts: Id<'connection'>[]; ask: boolean }>();
    for (const p of live) {
      const found = await this.gate.accountsFor(p, limits.get(p.id), account);
      if (found) usable.set(p.id, found);
    }
    const open = live.filter((p) => usable.has(p.id));
    if (live.length > 0 && open.length === 0)
      return { blocked: await this.gate.blocked(live[0]!, limits.get(live[0]!.id)) };
    const asks = new Set(open.filter((p) => usable.get(p.id)!.ask).map((p) => p.id));
    for (const permission of pick(open, asks, capability.effect)) {
      const ask = asks.has(permission.id);
      const { accounts } = usable.get(permission.id)!;
      // A read of all your accounts names those it left out; one naming an account leaves none out.
      const blocked = limits.get(permission.id)?.own?.blocked ?? [];
      const leftOut = account ? [] : await this.gate.names(permission, blocked);
      // Held as a kept read, which the holder sees read again by ID, or on
      // the owner's own device, which shows it to them before it answers.
      if (ask && (!executions || !access.canHold(capability.id)))
        throw new AccessError('result_unavailable', 'this read cannot wait for you to confirm it');
      if (executions && (ask || permission.terms.before_release === true)) {
        const held = await executions.latest({
          permissionId: permission.id,
          holderId: caller.userId,
          clientId: caller.clientId,
          capability: capability.id,
          fingerprint,
        });
        if (
          held?.kept &&
          held.expiresAt > this.now() &&
          (held.review === 'pending' || held.review === 'approved')
        )
          return {
            permission,
            ask,
            held,
            accounts,
            leftOut,
            auto: limits.get(permission.id)?.auto,
          };
      }
      if (permission.once && permission.uses > 0) {
        if (continuing)
          return {
            permission,
            ask,
            held: null,
            accounts,
            leftOut,
            auto: limits.get(permission.id)?.auto,
          };
        continue;
      }
      const used = await store.use(permission.id, this.now());
      if (used && covers(rule, used, call))
        return {
          permission: used,
          ask,
          held: null,
          accounts,
          leftOut,
          auto: limits.get(permission.id)?.auto,
        };
    }
    return null;
  }
}

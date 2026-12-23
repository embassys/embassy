/**
 * Writes on someone else's accounts, confirmed one by one: a
 * write is held under a live permission for the owner to confirm (the holder
 * first on Ask me), or with a new request that approval runs; the same write
 * asked again is that write, so it never runs twice. The holder's own data
 * runs at once.
 */
import type { Capability } from '@embassys/connector-sdk';
import type { Action, Permission, Id } from '@embassys/storage';
import { unlockOf } from '../account-locks.ts';
import type { WriteChoices } from '../access.ts';
import { canonical, digest } from '../canonical.ts';
import { mint } from '../grant.ts';
import { AccessError, type AccountChoice } from '../errors.ts';
import type { StagedUploadRef, WritePayload } from '../sealed.ts';
import { autoFor } from './auto.ts';
import { coversAnAccount, type Gate, type Limit } from './gate.ts';
import { callTerms, covers } from './policy/rules.ts';
import {
  accountsOf,
  actionStatus,
  inputDigest,
  pick,
  reviewedFirst,
  statusOf,
} from './policy/terms.ts';
import type { Requests } from './requests.ts';
import { purposeOf, type Clock } from './shared.ts';
import {
  WRITE_REVIEW_MINUTES,
  type CallOutcome,
  type CallRequest,
  type ConfirmChoice,
  type Person,
  type PermissionsOptions,
  type WriteView,
} from './types.ts';
import {
  presentWriteInput,
  type CheckedUpload,
  type RequestedUpload,
  type Uploads,
} from './uploads.ts';
import type { Writes } from './writes.ts';

type Needs = Pick<
  PermissionsOptions,
  'store' | 'actions' | 'access' | 'connections' | 'writeReviewMinutes' | 'auto'
>;

function describeChoices(options: AccountChoice[]): string {
  const uniqueAccounts = new Set(options.map((o) => o.account_id));
  const items = options.map((o) => {
    if (!o.destination) return o.account;
    const tag = o.primary ? ' (default)' : '';
    return uniqueAccounts.size === 1
      ? `${o.destination}${tag}`
      : `${o.account} — ${o.destination}${tag}`;
  });
  return `name one of ${items.join(', ')}`;
}

export class WriteReviews {
  private readonly options: Needs;
  private readonly gate: Gate;
  private readonly requests: Requests;
  private readonly writes: Writes;
  private readonly clock: Clock;
  private readonly uploads: Uploads | undefined;

  constructor(
    options: Needs,
    gate: Gate,
    requests: Requests,
    writes: Writes,
    clock: Clock,
    uploads?: Uploads,
  ) {
    this.options = options;
    this.gate = gate;
    this.requests = requests;
    this.writes = writes;
    this.clock = clock;
    this.uploads = uploads;
  }

  private now(): Date {
    return this.clock.now();
  }

  /**
   * A write on someone else's accounts: the same write as before is reported
   * as it stands; a new one is held under a live permission for the owner to
   * confirm, or with a new request that approval runs.
   */
  async submit(
    request: CallRequest,
    capability: Capability<unknown>,
    owner: Person,
    again = false,
  ): Promise<CallOutcome> {
    const { store, actions } = this.options;
    const { gate, requests, writes } = this;
    const caller = request.caller;
    const call = await callTerms(capability, request.input, this.now());
    const uploadSpec = capability.uploads;
    if (uploadSpec) {
      const requested = call.input[uploadSpec.requestField];
      if (Array.isArray(requested) && requested.length > 0) {
        if (!this.uploads)
          throw new AccessError(
            'attachments_not_supported',
            'staged attachment uploads are not enabled on this server',
          );
        // Validate the capability's full input schema and check blocks/connectability
        // before minting any upload slots, so invalid or blocked calls write nothing.
        const parsed = capability.input.safeParse(call.input);
        if (!parsed.success)
          throw new AccessError(
            'invalid_input',
            parsed.error.issues[0]?.message ?? 'invalid attachment input',
          );
        requests.connectable(capability);
        const blocked = await gate.blockedOnSame(owner.id, caller, capability.id);
        if (blocked)
          return {
            status: 'assistant_blocked',
            owner,
            request: blocked.permission,
            ...(blocked.own ? { own: blocked.own } : {}),
          };
        const specs = (parsed.data as Record<string, unknown>)[
          uploadSpec.requestField
        ] as RequestedUpload[];
        const offers = await this.uploads.stage(caller, specs, uploadSpec);
        return { status: 'upload_required', owner, uploads: offers };
      }
    }
    let checkedUploads: CheckedUpload[] = [];
    if (uploadSpec) {
      const rawIds = call.input[uploadSpec.idsField];
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        if (!this.uploads)
          throw new AccessError(
            'attachments_not_supported',
            'staged attachment uploads are not enabled on this server',
          );
        checkedUploads = await this.uploads.resolveForCall(caller, rawIds.map(String), uploadSpec);
      }
    }
    // On their own data, a tool set to Auto is decided once for this call (D264).
    const auto = autoFor(this.options.auto, request, owner.id, capability, call.input);
    const stagedRefs: StagedUploadRef[] | undefined =
      checkedUploads.length > 0 ? checkedUploads.map((u) => u.ref) : undefined;
    const payload: WritePayload = {
      input: call.input,
      account: request.account ?? null,
      ...(stagedRefs ? { uploads: stagedRefs } : {}),
    };
    const purpose = purposeOf(request);
    const key = await digest(`${capability.id}\n${canonical(payload)}`);
    // The first write the owner read when approving runs on this call without asking again.
    const reviewed = reviewedFirst(await inputDigest(capability.id, call.input));
    const exact = capability.approval.rule.match === 'exact';
    // A permission for one exact write is spent once it ran or failed;
    // asking for that same write again answers how it went.
    const consumed = async (permission: Permission): Promise<CallOutcome | null> => {
      if (!exact || permission.uses === 0) return null;
      const ran = (await actions.list({ permissionId: permission.id }))
        .filter((a) => a.key === key && actionStatus(a, this.now()) !== 'expired')
        .at(-1);
      if (ran) return writes.outcome(ran, permission, owner, false, request.caller);
      throw new AccessError('action_permission_consumed', 'this permission was for one write');
    };
    const hold = async (
      permission: Permission,
      reviewExpiresAt: Date,
      holderCheck = false,
      limit?: Limit,
      allowedAccounts?: Id<'connection'>[],
    ) => {
      let sealedPayload: WritePayload = payload;
      // Under an approved permission, check the account (and destination for own writes).
      // Own writes that will be held for confirmation (`holderCheck`) defer ambiguous
      // selection to the review page so the person is asked once; own writes that run
      // immediately (`!holderCheck`) and third-party writes refuse with `account_required`.
      if (statusOf(permission, this.now()) === 'approved') {
        const isOwn = permission.ownerId === permission.holderId;
        const grantAccounts = allowedAccounts ?? permission.connectionIds;
        const grant = mint({ kind: 'permission', permission, accounts: grantAccounts });
        if (isOwn) {
          const { resolved, choices } = await this.options.access.resolveWrite(grant, {
            capability: capability.id,
            account: payload.account ?? undefined,
            input: call.input,
            signal: request.signal,
            unlock: unlockOf(caller),
            includeDestinations: true,
          });
          if (!resolved && !holderCheck) {
            throw new AccessError('account_required', describeChoices(choices.options), {
              accounts: choices.options,
            });
          }
          if (resolved) {
            sealedPayload = {
              ...payload,
              account: resolved.account,
              ...(resolved.bindings ? { bindings: resolved.bindings } : {}),
            };
          } else if (choices.field) {
            // The review can use the agent's list, filtered to the accounts
            // still allowed when the person sees and confirms the write.
            const protectedIds = new Set<string | null>(
              await Promise.all(
                grantAccounts.map(async (id) =>
                  (await this.options.connections.isLocked(id)) ? id : null,
                ),
              ),
            );
            const destinations = choices.options.flatMap((o) =>
              o.destination_id && protectedIds.has(o.account_id)
                ? [
                    {
                      account_id: o.account_id,
                      destination_id: o.destination_id,
                      destination: o.destination ?? o.destination_id,
                      primary: o.primary,
                    },
                  ]
                : [],
            );
            if (destinations.length) sealedPayload = { ...payload, destinations };
          }
        } else {
          await this.options.access.accounts(grant, {
            capability: capability.id,
            account: payload.account ?? undefined,
          });
        }
      }
      // Refuse reusing an upload already bound to a different write before holding a new row.
      if (checkedUploads.length > 0) {
        const existing = await actions.latest(permission.id, key);
        const existingId =
          existing && actionStatus(existing, this.now()) !== 'expired' ? existing.id : null;
        for (const item of checkedUploads) {
          if (item.row.status === 'attached' && item.row.actionId !== existingId)
            throw new AccessError(
              'upload_already_used',
              `attachment ${item.row.filename} was already used by another write`,
            );
        }
      }
      const held = await actions.hold(
        {
          holderCheck,
          permissionId: permission.id,
          ownerId: owner.id,
          holderId: caller.userId,
          capability: capability.id,
          key,
          sealed: await writes.inputs.seal(sealedPayload, { permissionId: permission.id, key }),
          requestedBy: caller.clientId,
          reviewExpiresAt,
          ...(limit?.auto ? { auto: limit.auto } : {}),
          // This write's own reason: the permission's is its first request's.
          ...(purpose ? { purpose } : {}),
        },
        this.now(),
      );
      if (stagedRefs && this.uploads) {
        try {
          await this.uploads.bindToAction(stagedRefs, held.action.id, reviewExpiresAt);
        } catch (error) {
          if (held.created)
            await actions.finish(held.action.id, {
              status: 'failed',
              error: 'upload_already_used',
            });
          throw error;
        }
      }
      if (held.created)
        await this.options.access.events.write(held.action, 'created', {
          input: sealedPayload.input,
          connectionIds: accountsOf(sealedPayload, permission),
        });
      return held;
    };
    // As long as the admin lets a held write wait (D57), and never past the permission's end.
    const reviewEnds = (permission: Permission) => {
      const minutes = this.options.writeReviewMinutes ?? WRITE_REVIEW_MINUTES.default;
      const ends = this.now().getTime() + minutes * 60_000;
      return new Date(Math.min(ends, permission.validUntil?.getTime() ?? ends));
    };
    const rule = capability.approval.rule;
    const usable = (p: Permission) =>
      statusOf(p, this.now()) === 'approved' &&
      (!p.validUntil || p.validUntil > this.now()) &&
      !(p.once && p.uses > 0) &&
      coversAnAccount(p) &&
      covers(rule, p, call);

    if (request.requestId) {
      const followed = await requests.followed(request.requestId, caller, owner, capability);
      const known = await actions.latest(followed.id, key);
      if (known && !(actionStatus(known, this.now()) === 'expired' && reviewed(followed)))
        return writes.outcome(known, followed, owner, false, request.caller);
      const status = statusOf(followed, this.now());
      if (status === 'denied') return { status: 'declined', owner, request: followed };
      if (status === 'withdrawn' || status === 'expired')
        return { status, owner, request: followed };
      // Only a write the request covers is held under it.
      if (!covers(rule, followed, call))
        return { status: 'permission_inactive', owner, request: followed };
      if (status === 'pending') {
        const { action } = await hold(followed, followed.requestExpiresAt);
        return writes.outcome(action, followed, owner, false, request.caller);
      }
      if (!usable(followed)) return { status: 'permission_inactive', owner, request: followed };
      const spent = await consumed(followed);
      if (spent) return spent;
      const limit = (await gate.limits([followed], caller.clientId, undefined, auto)).get(
        followed.id,
      );
      const allowed = await gate.accountsFor(followed, limit, request.account);
      if (!allowed) {
        const blocked = await gate.blocked(followed, limit);
        return {
          status: 'assistant_blocked',
          owner,
          request: followed,
          ...(blocked.own ? { own: blocked.own } : {}),
        };
      }
      return this.heldWrite(
        await hold(followed, reviewEnds(followed), allowed.ask, limit, allowed.accounts),
        followed,
        owner,
        request,
        reviewed(followed),
      );
    }

    // The same write under any live permission is that write.
    const live = pick(
      (
        await store.live(
          { ownerId: owner.id, holderId: caller.userId, capability: capability.id },
          this.now(),
        )
      ).filter((p) => covers(rule, p, call)),
    );
    for (const permission of live) {
      const known = await actions.latest(permission.id, key);
      if (
        known &&
        ['pending_review', 'running', 'succeeded'].includes(actionStatus(known, this.now()))
      )
        return writes.outcome(known, permission, owner, false, request.caller);
    }
    // Not one the holder blocked this assistant on, nor on the account it
    // names; one with no Ask me first.
    const limits = await gate.limits(live, caller.clientId, undefined, auto);
    const open: Permission[] = [];
    const asks = new Set<Id<'permission'>>();
    const allowedByPermission = new Map<Id<'permission'>, Id<'connection'>[]>();
    for (const p of live) {
      const allowed = await gate.accountsFor(p, limits.get(p.id), request.account);
      if (!allowed) continue;
      open.push(p);
      allowedByPermission.set(p.id, allowed.accounts);
      if (allowed.ask) asks.add(p.id);
    }
    const permission = pick(open, asks).find(usable);
    if (!permission && live.some(usable) && !open.some(usable)) {
      const first = live.find(usable)!;
      const blocked = await gate.blocked(first, limits.get(first.id));
      return {
        status: 'assistant_blocked',
        owner,
        request: first,
        ...(blocked.own ? { own: blocked.own } : {}),
      };
    }
    if (permission) {
      const spent = await consumed(permission);
      if (spent) return spent;
      return this.heldWrite(
        await hold(
          permission,
          reviewEnds(permission),
          asks.has(permission.id),
          limits.get(permission.id),
          allowedByPermission.get(permission.id),
        ),
        permission,
        owner,
        request,
        reviewed(permission),
      );
    }

    // Nothing covers it: ask, holding this write with the request; approving runs it.
    requests.connectable(capability);
    const blocked = await gate.blockedOnSame(owner.id, caller, capability.id);
    if (blocked)
      return {
        status: 'assistant_blocked',
        owner,
        request: blocked.permission,
        ...(blocked.own ? { own: blocked.own } : {}),
      };
    const { permission: asked, created } = await requests.ask(request, capability, owner, call);
    // Your own, approved at once: the write runs under it as under any live
    // permission (D42), naming its account first.
    if (!again && (await requests.approveOwn(asked, capability)))
      return this.submit(request, capability, owner, true);
    const held = await hold(asked, asked.requestExpiresAt);
    const own = await requests.approveOwn(asked, capability);
    // Approved and left for this call to run (an exact write, or over several accounts).
    const ready = async (outcome: CallOutcome) =>
      outcome.status === 'expired' && reviewed(await store.get(asked.id))
        ? this.submit(request, capability, owner)
        : outcome;
    if (own)
      return ready(
        await writes.outcome(
          (await actions.get(held.action.id)) ?? held.action,
          own,
          owner,
          created,
          caller,
        ),
      );
    if (!created)
      return ready(await writes.outcome(held.action, asked, owner, false, request.caller));
    await requests.tell(asked, owner, caller.userId);
    if (asked.ownerId === asked.holderId)
      return writes.outcome(held.action, asked, owner, true, request.caller);
    return ready(
      await writes.waitFor(held.action, asked, owner, true, request.caller, request.signal),
    );
  }

  /**
   * A write just held under a live permission: on the holder's own data it
   * runs at once, as there is no one else to confirm it, unless they check
   * it first (Ask me); otherwise the call waits briefly for the confirmation.
   */
  private async heldWrite(
    { action, created }: { action: Action; created: boolean },
    permission: Permission,
    owner: Person,
    request: Pick<CallRequest, 'caller' | 'signal'>,
    reviewed = false,
  ): Promise<CallOutcome> {
    const { writes } = this;
    if (!created) return writes.outcome(action, permission, owner, false, request.caller);
    // The write the owner approved on the request page, or one on the holder's own data.
    if ((reviewed || permission.ownerId === permission.holderId) && !action.holderCheck)
      return writes.outcome(
        await writes.run(action, permission, { caller: request.caller }),
        permission,
        owner,
        true,
        request.caller,
      );
    return writes.waitFor(action, permission, owner, true, request.caller, request.signal);
  }

  /**
   * A write held for this person to confirm under an approved permission,
   * with what it would do: the holder's while they check it first (Ask me),
   * then the owner's. A held write under a request that
   * still waits is the request's, not a review yet.
   */
  async review(
    userId: Id<'user'>,
    actionId: Id<'action'>,
  ): Promise<WriteView & { permission: Permission }> {
    const { actions, store } = this.options;
    const held = await actions.get(actionId);
    const theirs = held && (held.holderCheck ? held.holderId === userId : held.ownerId === userId);
    const permission = theirs ? await store.get(held!.permissionId) : null;
    const now = this.now();
    if (!held || !permission || permission.status === 'pending')
      throw new AccessError('not_found', 'no write waiting for you has that ID');
    const status = actionStatus(held, now);
    if (status === 'expired') throw new AccessError('review_expired', 'this write lapsed');
    const payload = status === 'pending_review' ? await this.writes.payload(held) : null;
    if (!payload) throw new AccessError('review_already_decided', `this write is ${status}`);
    if (
      statusOf(permission, now) !== 'approved' ||
      (permission.validUntil && permission.validUntil <= now)
    )
      throw new AccessError('review_expired', 'the permission for this write ended');
    // The assistant is authorized again: not one the holder since disconnected or blocked.
    if (held.requestedBy) {
      const gate = await this.gate.assistantOn(
        permission,
        { userId: held.holderId, clientId: held.requestedBy },
        undefined,
        payload.input,
      );
      if ('refused' in gate)
        throw new AccessError(gate.refused, 'the holder no longer lets this assistant use it');
    }
    const idsField = this.options.access.capability(held.capability).uploads?.idsField;
    return {
      action: held,
      status,
      input: presentWriteInput(payload.input, payload.uploads, idsField),
      account: payload.account,
      ...(payload.bindings ? { bindings: payload.bindings } : {}),
      destinations: payload.destinations,
      ...(payload.uploads?.length ? { uploads: payload.uploads } : {}),
      permission,
    };
  }

  /**
   * Selectable account/destination choices for a held own-agent write when
   * the destination is not yet fixed (for example, several email accounts or
   * several writable calendars). Null when already decided or not an own write.
   */
  async reviewChoices(
    userId: Id<'user'>,
    actionId: Id<'action'>,
    signal?: AbortSignal,
  ): Promise<WriteChoices | null> {
    const { action, permission, input, account, bindings, destinations } = await this.review(
      userId,
      actionId,
    );
    if (permission.ownerId !== permission.holderId || permission.ownerId !== userId) return null;
    // Already resolved to a specific destination when held.
    if (account && bindings && Object.keys(bindings).length > 0) return null;
    const allowedAccounts = await this.allowedAccountsForReview(action, permission, input);
    const grant = mint({ kind: 'permission', permission, accounts: allowedAccounts });
    const { resolved, choices } = await this.options.access.resolveWrite(grant, {
      capability: action.capability,
      account: account ?? undefined,
      destinations,
      input: input ?? {},
      signal,
      includeDestinations: true,
    });
    return resolved ? null : choices;
  }

  /** Non-blocked accounts of `permission` that `action`'s assistant may use. */
  private async allowedAccountsForReview(
    action: Action,
    permission: Permission,
    input: Record<string, unknown> | null,
  ): Promise<Id<'connection'>[]> {
    if (!action.requestedBy) return permission.connectionIds;
    const limit = (
      await this.gate.limits([permission], action.requestedBy, input ?? undefined)
    ).get(permission.id);
    const allowed = await this.gate.accountsFor(permission, limit, undefined);
    return allowed?.accounts ?? permission.connectionIds;
  }

  /** One staged attachment on a held write waiting for `userId` to confirm (D271). */
  async reviewAttachment(
    userId: Id<'user'>,
    actionId: Id<'action'>,
    index: number,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    const { action, uploads } = await this.review(userId, actionId);
    const ref = uploads?.[index];
    if (!ref || !this.uploads)
      throw new AccessError('attachment_not_found', `this write has no attachment ${index}`);
    return this.uploads.readFile(ref, action.holderId);
  }

  /** One staged attachment on the first write held with a pending request, for its owner alone (D271). */
  async requestAttachment(
    ownerId: Id<'user'>,
    permissionId: Id<'permission'>,
    index: number,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    const permission = await this.options.store.get(permissionId);
    if (!permission || permission.ownerId !== ownerId || permission.status !== 'pending')
      throw new AccessError('not_found', 'no pending request of yours has that ID');
    const held = (await this.writesOf(ownerId, permissionId)).find(
      (w) => w.status === 'pending_review' && w.input,
    );
    const ref = held?.uploads?.[index];
    if (!held || !ref || !this.uploads)
      throw new AccessError('attachment_not_found', `this request has no attachment ${index}`);
    return this.uploads.readFile(ref, held.action.holderId);
  }

  /**
   * Confirms a write held under a live permission: the holder's check passes
   * it to the owner, or runs it on their own data; the owner's runs it now.
   * For own-agent writes with multiple accounts or sub-destinations, `choice`
   * names the one picked on the review page.
   */
  async confirm(
    userId: Id<'user'>,
    actionId: Id<'action'>,
    choice?: ConfirmChoice,
  ): Promise<Action> {
    const { action, permission, input, account, bindings, destinations } = await this.review(
      userId,
      actionId,
    );
    const isOwn = permission.ownerId === permission.holderId && permission.ownerId === userId;
    let resolvedChoice:
      | { account?: string | undefined; bindings?: Record<string, unknown> | undefined }
      | undefined;
    if (isOwn) {
      const allowedAccounts = await this.allowedAccountsForReview(action, permission, input);
      const grant = mint({ kind: 'permission', permission, accounts: allowedAccounts });
      const explicitAccount = choice?.account?.trim() || account || undefined;
      const explicitDest = choice?.destination?.trim() || undefined;
      // If both account and bindings were already resolved when held and caller didn't override, keep them.
      if (
        !choice?.account &&
        !choice?.destination &&
        account &&
        bindings &&
        Object.keys(bindings).length > 0
      ) {
        resolvedChoice = { account, bindings };
      } else {
        const { resolved, choices } = await this.options.access.resolveWrite(grant, {
          capability: action.capability,
          account: explicitAccount,
          destination: explicitDest,
          destinations,
          input: input ?? {},
          includeDestinations: true,
        });
        if (resolved) {
          resolvedChoice = { account: resolved.account, bindings: resolved.bindings };
        } else if (!choice?.account && !choice?.destination && choices.defaultIndex !== null) {
          // Backwards compatibility: an older app confirming a single-account write
          // without naming a sub-destination defaults to the account's primary one.
          const fallback = choices.options[choices.defaultIndex]!;
          const fallbackRes = await this.options.access.resolveWrite(grant, {
            capability: action.capability,
            account: fallback.account_id,
            destination: fallback.destination_id,
            destinations,
            input: input ?? {},
            includeDestinations: true,
          });
          if (fallbackRes.resolved) {
            resolvedChoice = {
              account: fallbackRes.resolved.account,
              bindings: fallbackRes.resolved.bindings,
            };
          }
        } else {
          throw new AccessError(
            'account_choice_required',
            `choose which ${choices.noun} to use before confirming`,
          );
        }
      }
    }
    if (!action.holderCheck)
      return this.writes.run(action, permission, { approvedBy: userId, choice: resolvedChoice });
    const passed = await this.options.actions.pass(actionId, userId, this.now());
    if (!passed) throw new AccessError('review_already_decided', 'this write was already decided');
    // On their own data the holder is the owner too: their check is the only one; and
    // the first write the owner approved on the request page is not asked of them again.
    if (
      permission.ownerId === permission.holderId ||
      (input !== null && reviewedFirst(await inputDigest(action.capability, input))(permission))
    )
      return this.writes.run(passed, permission, { approvedBy: userId, choice: resolvedChoice });
    // `confirmed`: the holder's check passed it on to the owner.
    await this.options.access.events.write(
      passed,
      'confirmed',
      { input, connectionIds: accountsOf({ account }, permission) },
      { actor: userId },
    );
    return passed;
  }

  /** Refuses a held write, as the holder while they check it or the owner after. */
  async refuse(userId: Id<'user'>, actionId: Id<'action'>): Promise<Action> {
    const { permission, input, account, uploads } = await this.review(userId, actionId);
    const refused = await this.options.actions.reject(actionId, userId, this.now());
    if (!refused) throw new AccessError('review_already_decided', 'this write was already decided');
    if (uploads?.length) await this.uploads?.dropBytes(uploads);
    await this.options.access.events.write(
      refused,
      'rejected',
      { input, connectionIds: accountsOf({ account }, permission) },
      { actor: userId },
    );
    return refused;
  }

  /** The writes under a permission, with what each would do while it is held, for either side. */
  async writesOf(userId: Id<'user'>, permissionId: Id<'permission'>): Promise<WriteView[]> {
    const { store, actions } = this.options;
    const permission = await store.get(permissionId);
    if (!permission || (permission.ownerId !== userId && permission.holderId !== userId)) return [];
    const now = this.now();
    const idsField = this.options.access.capability(permission.capability).uploads?.idsField;
    return Promise.all(
      (await actions.list({ permissionId })).map(async (action) => {
        const status = actionStatus(action, now);
        const payload = status === 'pending_review' ? await this.writes.payload(action) : null;
        return {
          action,
          status,
          input: payload ? presentWriteInput(payload.input, payload.uploads, idsField) : null,
          account: payload?.account ?? null,
          ...(payload?.uploads?.length ? { uploads: payload.uploads } : {}),
        };
      }),
    );
  }

  /**
   * Writes waiting for this person to confirm under approved permissions,
   * oldest first: as owner, and as holder where they check first (Ask me).
   */
  async reviews(userId: Id<'user'>): Promise<Action[]> {
    const { store, actions } = this.options;
    const now = this.now();
    const [owned, checked] = await Promise.all([
      actions.list({ ownerId: userId, status: 'pending_review' }),
      actions.list({ holderId: userId, status: 'pending_review' }),
    ]);
    const held = [...owned.filter((a) => !a.holderCheck), ...checked.filter((a) => a.holderCheck)]
      .filter((a) => actionStatus(a, now) === 'pending_review')
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    const approved = new Map<Id<'permission'>, Promise<boolean>>();
    const isApproved = (id: Id<'permission'>) => {
      if (!approved.has(id))
        approved.set(
          id,
          store.get(id).then((p) => p !== null && statusOf(p, now) === 'approved'),
        );
      return approved.get(id)!;
    };
    const keep = await Promise.all(held.map((a) => isApproved(a.permissionId)));
    return held.filter((_, i) => keep[i]);
  }
}

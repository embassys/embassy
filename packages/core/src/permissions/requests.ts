/**
 * A request's life: asked (or joined), told to the owner,
 * approved with the owner's choices (or at once, for one's own assistant),
 * denied, withdrawn, asked for longer, revoked, and accounts dropped from it.
 */
import type { Capability } from '@embassys/connector-sdk';
import {
  parseId,
  type Atomic,
  type AutoDecision,
  type Id,
  type Permission,
  type PermissionTerms,
} from '@embassys/storage';
import type { PreviewResult } from '../access.ts';
import { digest } from '../canonical.ts';
import { AccessError } from '../errors.ts';
import { permissionFacts } from '../events.ts';
import { sequentialAtomic } from '../sequential.ts';
import { callTerms, requestInput, type CallTerms } from './policy/rules.ts';
import { defaultOf, toolFor } from './tools.ts';
import {
  actionStatus,
  awaitingDispatch,
  checkBindings,
  extendable,
  extendsOf,
  inputDigest,
  ownerBindings,
  statusOf,
} from './policy/terms.ts';
import { DAY_MS, purposeOf, type Clock } from './shared.ts';
import {
  type ApprovalChoice,
  type CheckedApproval,
  DEFAULT_DAYS,
  EACH_TIME_ASK_MS,
  EACH_TIME_MS,
  eachTimeKey,
  MAX_PENDING,
  ONCE_DAYS,
  OWN_APPROVAL_NOTE,
  REQUEST_DAYS,
  type CallRequest,
  type Caller,
  type Decision,
  type Person,
  type PermissionsOptions,
} from './types.ts';
import type { Writes } from './writes.ts';

type Needs = Pick<
  PermissionsOptions,
  | 'store'
  | 'atomic'
  | 'actions'
  | 'executions'
  | 'access'
  | 'connections'
  | 'people'
  | 'devices'
  | 'keys'
  | 'notify'
>;

export class Requests {
  private readonly options: Needs;
  private readonly writes: Writes;
  private readonly clock: Clock;
  /** Writes a change and its audit event together (`Storage.atomic`). */
  private readonly atomic: Atomic;

  constructor(options: Needs, writes: Writes, clock: Clock) {
    this.options = options;
    this.writes = writes;
    this.clock = clock;
    this.atomic =
      options.atomic ??
      sequentialAtomic({
        permissions: options.store,
        actions: options.actions,
        audit: options.access.events.audit,
      });
  }

  private now(): Date {
    return this.clock.now();
  }

  /** Joins the caller's waiting request for the same thing, or makes one. */
  async ask(
    request: CallRequest,
    capability: Capability<unknown>,
    owner: Person,
    call: CallTerms,
  ): Promise<{ permission: Permission; created: boolean }> {
    const { store } = this.options;
    const now = this.now();
    // An end the holder asks for must be in the future.
    if (request.expiresAt && request.expiresAt <= now)
      throw new AccessError('expires_at_invalid', 'the end must be in the future');
    if ((await store.pendingCount(request.caller.userId, now)) >= MAX_PENDING)
      throw new AccessError(
        'too_many_pending_requests',
        `at most ${MAX_PENDING} requests can wait for an answer at once`,
      );
    return store.request(
      {
        ownerId: owner.id,
        holderId: request.caller.userId,
        capability: capability.id,
        terms: call.terms,
        termsKey: call.key,
        purpose: purposeOf(request) ?? capability.approval.purpose.slice(0, 300),
        requestedBy: request.caller.clientId,
        requestExpiresAt: new Date(now.getTime() + REQUEST_DAYS * DAY_MS),
        askedUntil: request.expiresAt && request.expiresAt > now ? request.expiresAt : null,
      },
      now,
    );
  }

  /**
   * Asks the person first about one of their own agent's reads that their
   * setting for the tool holds for them (Ask each time, or Auto that asked):
   * nothing is read until they approve it (D267). Joins their waiting
   * request for the same call, or makes one, kept apart from any other
   * request by its key. It says why, as a held review does: the tool, the
   * account where the read touched one, and where Auto asked, its decision:
   * why, and the judge's scores where it was asked (D268).
   */
  async askEachTime(
    request: CallRequest,
    capability: Capability<unknown>,
    owner: Person,
    call: CallTerms,
    accounts: Id<'connection'>[],
    auto?: AutoDecision,
  ): Promise<{ permission: Permission; created: boolean }> {
    const { store, connections } = this.options;
    const now = this.now();
    const tool = toolFor(capability, call.input);
    const label =
      accounts.length === 1
        ? ((await connections.serving(owner.id, capability.id, { includeInactive: true })).find(
            (c) => c.id === accounts[0],
          )?.label ?? null)
        : null;
    if ((await store.pendingCount(request.caller.userId, now)) >= MAX_PENDING)
      throw new AccessError(
        'too_many_pending_requests',
        `at most ${MAX_PENDING} requests can wait for an answer at once`,
      );
    return store.request(
      {
        ownerId: owner.id,
        holderId: request.caller.userId,
        capability: capability.id,
        terms: {
          ...call.terms,
          each_time: true,
          asked_because: {
            tool_id: tool.id,
            tool: tool.label,
            account: label,
            ...(auto ? { note: auto.note } : {}),
            ...(auto?.scores ? { scores: auto.scores } : {}),
          },
        },
        termsKey: eachTimeKey(call.key),
        purpose: purposeOf(request) ?? capability.approval.purpose.slice(0, 300),
        requestedBy: request.caller.clientId,
        requestExpiresAt: new Date(now.getTime() + EACH_TIME_ASK_MS),
        askedUntil: null,
      },
      now,
    );
  }

  /**
   * Whether a read on these accounts of the owner's is asked of them first
   * (D267): every one answers at once. A phone shows its owner what it would
   * answer before it does, so a read on one is held for it as before (D54).
   */
  async asksFirst(ownerId: Id<'user'>, capabilityId: string, accounts: Id<'connection'>[]) {
    const serving = await this.options.connections.serving(ownerId, capabilityId, {
      includeInactive: true,
    });
    return accounts.every((id) => {
      const connector = serving.find((c) => c.id === id)?.connector;
      return connector !== undefined && this.options.access.answersAtOnce(connector);
    });
  }

  /** Tells the owner a new request waits for them; a failure is logged, never thrown. */
  async tell(request: Permission, owner: Person, holderId: Id<'user'>): Promise<void> {
    const { notify, people, access } = this.options;
    try {
      const holder = await people.get(holderId);
      if (!holder) return;
      // What the audit trail and the server's news hear as a request waiting for its owner.
      await access.events.emit({
        type: 'permission.requested',
        permission: permissionFacts(request),
        actor: holderId,
      });
      if (notify) await notify(request, owner, holder);
    } catch (error) {
      console.error('request notification failed', error);
    }
  }

  /**
   * A request for something the admin has not set up a connector for yet,
   * yours or anyone's: refused as `not_connected`, since nobody could connect
   * an account to approve it with. It says what the server offers, nothing
   * about the person asked.
   */
  connectable(capability: Capability<unknown>): void {
    if (!this.options.connections.connectable(capability.id))
      throw new AccessError('not_connected', capability.id);
  }

  /** The caller's earlier request named by `request_id`, checked against this call. */
  async followed(
    requestId: string,
    caller: Caller,
    owner: Person,
    capability: Capability<unknown>,
  ): Promise<Permission> {
    // As the assistant gave it: an ID that cannot be a request's names none.
    const id = parseId('permission', requestId);
    const followed = id ? await this.options.store.get(id) : null;
    if (!followed || followed.holderId !== caller.userId)
      throw new AccessError('not_found', 'no request of yours has that request_id');
    if (followed.ownerId !== owner.id || followed.capability !== capability.id)
      throw new AccessError('request_mismatch', 'request_id names a different request');
    return followed;
  }

  /** The request a device's ask was made under, checked against this call as `followed` is. */
  async followedAsk(
    ask: {
      holderId: Id<'user'>;
      clientId: string;
      ownerId: Id<'user'>;
      capability: string;
      permissionId: Id<'permission'> | null;
    },
    caller: Caller,
    owner: Person,
    capability: Capability<unknown>,
  ): Promise<Permission> {
    if (ask.holderId !== caller.userId || ask.clientId !== caller.clientId || !ask.permissionId)
      throw new AccessError('not_found', 'no request of yours has that request_id');
    if (ask.ownerId !== owner.id || ask.capability !== capability.id)
      throw new AccessError('request_mismatch', 'request_id names a different request');
    return this.followed(ask.permissionId, caller, owner, capability);
  }

  /**
   * Approves the owner's own agent's request at once, as the owner's
   * approve button would, with the owner's choices made for them: every
   * account that serves it, the end asked for (else 30 days), each option's
   * default (D42). Own permissions are bookkeeping: what an agent may do
   * with each tool is the person's settings (D263), which the gate applies
   * on every call. It waits instead when no account serves it yet, or when
   * one approval covers one account and the owner has several to choose
   * from. One that waited for an account is approved when asked again once
   * there is one.
   */
  async approveOwn(
    request: Permission,
    capability: Capability<unknown>,
  ): Promise<Permission | null> {
    if (request.ownerId !== request.holderId) return null;
    const serving = await this.options.connections.serving(request.ownerId, request.capability);
    if (serving.length === 0) return null;
    // Where one approval covers one account (a location device), the owner chooses it.
    if (capability.approval.oneAccount && serving.length > 1) return null;
    return this.approve(request.ownerId, request.id, {
      note: OWN_APPROVAL_NOTE,
      connectionIds: serving.map((c) => c.id),
      bindings: Object.fromEntries((capability.bindings ?? []).map((o) => [o.name, o.default])),
      // Your own attachments too (D42).
      attachmentDownloads: true,
    });
  }

  /**
   * Adds a newly connected account to the owner's live own permissions it
   * can serve: they cover every account of
   * their kind. An assistant allowed on selected accounts keeps its list.
   */
  async joinOwn(ownerId: Id<'user'>, connectionId: Id<'connection'>): Promise<string[]> {
    const { store, connections } = this.options;
    const now = this.now();
    const added: string[] = [];
    for (const permission of await store.list({ ownerId })) {
      if (
        permission.holderId !== ownerId ||
        statusOf(permission, now) !== 'approved' ||
        (permission.validUntil && permission.validUntil <= now) ||
        permission.connectionIds.includes(connectionId)
      )
        continue;
      const serving = await connections.serving(ownerId, permission.capability);
      if (!serving.some((c) => c.id === connectionId)) continue;
      if (await store.addConnection(permission.id, ownerId, connectionId, now))
        added.push(permission.id);
    }
    return added;
  }

  /**
   * Checks the owner's choices for approving `request` as the client API's
   * approve route takes them, before anything is decided: the accounts (`account_choice_required`
   * when none or two ways are named; each must serve it, `connector_not_found`,
   * and none may need reconnecting, `connector_reauth_required`), nothing left
   * for the requester to choose (`exact_inputs_required`), the one check
   * the client API asks for (`guardrail_choice_required`: `before_release` for a
   * read, `before_mutation` for a write, except a write to a recipient or a
   * window, which is always confirmed one by one), and that each result can
   * be checked where the owner asks to (`review_not_available`). Answers the
   * accounts, once each, and the checks chosen.
   */
  async checkApproval(
    ownerId: Id<'user'>,
    request: Permission,
    choice: ApprovalChoice,
  ): Promise<CheckedApproval> {
    const { connections, access } = this.options;
    const ids = choice.connectionIds;
    if (!ids?.length)
      throw new AccessError(
        'account_choice_required',
        'choose the account, or accounts, this permission covers',
      );
    const serving = await connections.serving(ownerId, request.capability, {
      includeInactive: true,
    });
    // Only the owner's accounts that serve it, as their own IDs.
    const chosen = [...new Set(ids)].map((account) => serving.find((s) => s.id === account)?.id);
    if (!chosen.every((account): account is Id<'connection'> => account !== undefined))
      throw new AccessError(
        'connector_not_found',
        'no such connector, or it cannot serve this request',
      );
    // An account that must be reconnected first would refuse every use.
    if (
      chosen.some(
        (account) => serving.find((s) => s.id === account)!.status === 'reconnect_required',
      )
    )
      throw new AccessError('connector_reauth_required', 'reconnect this account before approving');
    // An approval is exact: nothing is left for the requester to choose later.
    if (choice.narrowableParams?.length || choice.dataWindow != null)
      throw new AccessError(
        'exact_inputs_required',
        'a permission is for the inputs asked; nothing can be left open',
      );
    const capability = access.capability(request.capability);
    const write = capability.effect === 'write';
    const scopedWrite = write && capability.approval.rule.match !== 'exact';
    const guard = write ? 'before_mutation' : 'before_release';
    const guardrails = choice.guardrails;
    if (
      !scopedWrite &&
      (!guardrails ||
        Object.keys(guardrails).length !== 1 ||
        typeof guardrails[guard] !== 'boolean')
    )
      throw new AccessError('guardrail_choice_required', `choose ${guard}, true or false`);
    const checkEach = !write && guardrails?.before_release === true;
    const confirmWrite = write && !scopedWrite && guardrails?.before_mutation === true;
    if (
      checkEach &&
      !access.canCheckEach(
        request.capability,
        chosen.map((account) => serving.find((s) => s.id === account)!.connector),
      )
    )
      throw new AccessError(
        'review_not_available',
        'checking each result first is not available on these accounts',
      );
    return { connectionIds: chosen, checkEach, confirmWrite };
  }

  /** The owner approves a waiting request, choosing how long and which accounts. */
  async approve(
    ownerId: Id<'user'>,
    id: Id<'permission'>,
    decision: Decision = {},
  ): Promise<Permission> {
    const { store, connections, access, actions } = this.options;
    const now = this.now();
    const request = await store.get(id);
    if (!request || request.ownerId !== ownerId)
      throw new AccessError('not_found', 'no request to you has that ID');
    if (statusOf(request, now) !== 'pending')
      throw new AccessError('invalid_decision', `this request is ${statusOf(request, now)}`);
    const capability = access.capability(request.capability);
    const serving = await connections.serving(ownerId, request.capability, {
      includeInactive: true,
    });
    const chosen = decision.connectionIds ?? serving.map((c) => c.id);
    if (chosen.length === 0)
      throw new AccessError('invalid_decision', 'connect an account for this first');
    if (!chosen.every((id) => serving.some((c) => c.id === id)))
      throw new AccessError('invalid_decision', 'an account chosen does not serve this request');
    // A location permission names the one device that answers it.
    const oneAccount = capability.approval.oneAccount;
    if (oneAccount && new Set(chosen).size !== 1)
      throw new AccessError(oneAccount.refusal, oneAccount.message);

    let once = false;
    let validUntil: Date | null;
    const expiry = decision.expiry;
    // An own agent's read asked first covers that call alone, for a short while,
    // whatever end is chosen: the person's setting asks again next time (D267).
    const eachTime = request.terms.each_time === true && request.holderId === request.ownerId;
    if (eachTime) {
      validUntil = new Date(now.getTime() + EACH_TIME_MS);
    } else if (expiry?.mode === 'once') {
      once = true;
      validUntil = new Date(now.getTime() + ONCE_DAYS * DAY_MS);
    } else if (expiry?.mode === 'forever') {
      validUntil = null;
    } else if (expiry?.mode === 'until') {
      if (!(expiry.until > now))
        throw new AccessError('invalid_decision', 'the end must be in the future');
      validUntil = expiry.until;
    } else {
      validUntil =
        request.askedUntil && request.askedUntil > now
          ? request.askedUntil
          : new Date(
              now.getTime() +
                Math.min(decision.validityDays ?? DEFAULT_DAYS, DEFAULT_DAYS) * DAY_MS,
            );
    }
    // Some things are shared with someone else for a short time only (where the owner is).
    const maxDays = capability.approval.maxDays;
    if (maxDays !== undefined && request.holderId !== request.ownerId) {
      const latest = new Date(now.getTime() + maxDays * DAY_MS);
      if (validUntil === null || validUntil > latest) validUntil = latest;
    }
    const owner: PermissionTerms = {
      ...ownerBindings(capability, decision, chosen),
      // The choice is kept only where the records have attachments.
      ...(capability.keep?.files && decision.attachmentDownloads !== undefined
        ? { attachment_downloads: decision.attachmentDownloads }
        : {}),
      // Reads only: a write's parts are its receipt.
      ...(capability.effect === 'read' && decision.returnedFields
        ? { returned_fields: [...decision.returnedFields] }
        : {}),
      // Nothing to check on a read the person approved before it runs (D267).
      ...(capability.effect === 'read' && decision.checkEach && !eachTime
        ? { before_release: true }
        : {}),
    };
    // The first write of a scoped permission runs on approval when one
    // account runs it; an exact one (or `executeNow` there) waits for the assistant's
    // next call, which runs it without asking again (`reviewed_digest`).
    const accounts = [...new Set(chosen)];
    const exact = capability.approval.rule.match === 'exact';
    const confirmWrite = exact && decision.confirmWrite === true;
    if (decision.executeNow) {
      if (capability.effect !== 'write' || (!exact && accounts.length > 1) || confirmWrite)
        throw new AccessError(
          'immediate_action_not_approved',
          'only a write the owner read runs now',
        );
      if (accounts.length !== 1)
        throw new AccessError('immediate_action_one_account', 'choose the one account it runs on');
    }
    const [first] =
      capability.effect === 'write'
        ? (await actions.list({ permissionId: id })).filter(
            (a) => actionStatus(a, this.now()) === 'pending_review',
          )
        : [];
    const runNow = exact ? decision.executeNow === true : accounts.length === 1;
    if (confirmWrite) owner.before_mutation = true;
    // An exact write the owner confirms is held for them on the next call instead.
    const firstPayload =
      first && !runNow && !confirmWrite ? await this.writes.payload(first) : null;
    if (firstPayload) owner.reviewed_digest = await inputDigest(capability.id, firstPayload.input);
    // Approving a write sends that first message or adds that first event, on
    // one account; otherwise its held copy ends with the approval and the
    // assistant's next call runs it.
    const done = await access.events.change(
      this.atomic,
      (tx) => [
        tx.permissions.approve(
          id,
          ownerId,
          {
            once,
            validUntil,
            connectionIds: accounts,
            ...(Object.keys(owner).length ? { terms: { ...request.terms, ...owner } } : {}),
            ...(decision.note != null ? { decisionNote: decision.note } : {}),
          },
          now,
        ),
        ...(first && !runNow ? [tx.actions.settle(id, 'expired', now)] : []),
      ],
      {
        type: 'permission.approved',
        permission: permissionFacts({ ...request, once, validUntil, connectionIds: accounts }),
        actor: ownerId,
        extends: extendsOf(request),
      },
    );
    if (!done) throw new AccessError('invalid_decision', 'this request was already answered');
    const [approved] = done;
    await this.replaceExtended(approved, now);
    if (first && runNow) {
      try {
        await this.writes.run(first, approved);
      } catch (error) {
        console.error('first write failed', error);
      }
    }
    return (await store.get(id)) ?? approved;
  }

  /**
   * Ends the permission an approved request for longer replaces, so the
   * holder has one permission, the longer one. Nothing happens when it has
   * already ended or is not between the same two people.
   */
  private async replaceExtended(request: Permission, now: Date): Promise<void> {
    const { store, access } = this.options;
    const id = extendsOf(request);
    const old = id && id !== request.id ? await store.get(id) : null;
    if (
      !old ||
      old.ownerId !== request.ownerId ||
      old.holderId !== request.holderId ||
      old.capability !== request.capability
    )
      return;
    // `extended` is the revoke reason for a permission a longer one replaced; nothing
    // waits on it once it ended.
    await access.events.change(
      this.atomic,
      (tx) => [
        tx.permissions.revoke(old.id, request.ownerId, now, 'extended'),
        tx.actions.settle(old.id, 'expired', now),
      ],
      {
        type: 'permission.extended',
        permission: permissionFacts(old),
        actor: request.ownerId,
        replacement: request.id,
      },
    );
    // The new one's approval gives the keys afresh (D203).
    await this.options.keys?.forget(old.id);
  }

  /**
   * The holder asks for a live permission for longer (extend): a new
   * request for the same capability, inputs or scope and purpose, from the
   * holder with no assistant named, which reaches the owner like any other.
   * Approving it ends the permission it extends.
   */
  async extend(holderId: Id<'user'>, id: Id<'permission'>, until: Date): Promise<Permission> {
    const { store, access } = this.options;
    const now = this.now();
    const grant = await store.get(id);
    if (!grant || grant.holderId !== holderId)
      throw new AccessError('not_found', 'no permission you hold has that ID');
    if (!extendable(grant, access.capability(grant.capability), now))
      throw new AccessError(
        'grant_not_extendable',
        'only the holder of a live permission with an end can ask for longer',
      );
    if ((await this.extensions(holderId)).has(grant.id))
      throw new AccessError('extension_pending', 'you already asked for longer; it is waiting');
    if ((await store.pendingCount(holderId, now)) >= MAX_PENDING)
      throw new AccessError(
        'too_many_pending_requests',
        `at most ${MAX_PENDING} requests can wait for an answer at once`,
      );
    const owner = await this.options.people.get(grant.ownerId);
    if (!owner) throw new AccessError('not_found', 'no permission you hold has that ID');
    const { inputs, scope } = grant.terms;
    const { permission, created } = await store.request(
      {
        ownerId: grant.ownerId,
        holderId,
        capability: grant.capability,
        terms: {
          ...(inputs === undefined ? {} : { inputs }),
          ...(scope === undefined ? {} : { scope }),
          extends: grant.id,
        },
        termsKey: await digest(`${grant.termsKey}\nextends:${grant.id}`),
        purpose: grant.purpose,
        requestedBy: null,
        requestExpiresAt: new Date(now.getTime() + REQUEST_DAYS * DAY_MS),
        askedUntil: until,
      },
      now,
    );
    if (created) await this.tell(permission, owner, holderId);
    return permission;
  }

  /** The holder's waiting requests for longer, by the permission each extends. */
  async extensions(holderId: Id<'user'>): Promise<Map<string, string>> {
    const now = this.now();
    const waiting = new Map<string, string>();
    for (const p of await this.options.store.list({ holderId })) {
      const extended = extendsOf(p);
      if (extended && statusOf(p, now) === 'pending') waiting.set(extended, p.id);
    }
    return waiting;
  }

  /** The owner declines a waiting request, with a note both people see if they give one. */
  async deny(ownerId: Id<'user'>, id: Id<'permission'>, note?: string | null): Promise<Permission> {
    const missing = () => new AccessError('not_found', 'no waiting request to you has that ID');
    const request = await this.options.store.get(id);
    if (!request || request.ownerId !== ownerId) throw missing();
    const now = this.now();
    const pendingUploads = await this.writes.pendingUploads(id);
    // Declined, and the write held with it refused, together with its event.
    const done = await this.options.access.events.change(
      this.atomic,
      (tx) => [
        tx.permissions.deny(id, ownerId, now, note ?? null),
        tx.actions.settle(id, 'rejected', now),
      ],
      {
        type: 'permission.denied',
        permission: permissionFacts(request),
        actor: ownerId,
        note: note ?? null,
      },
    );
    if (!done) throw missing();
    await this.writes.dropUploads(pendingUploads);
    return done[0];
  }

  async withdraw(holderId: Id<'user'>, id: Id<'permission'>): Promise<Permission> {
    const missing = () => new AccessError('not_found', 'no waiting request of yours has that ID');
    const request = await this.options.store.get(id);
    if (!request || request.holderId !== holderId) throw missing();
    const now = this.now();
    const pendingUploads = await this.writes.pendingUploads(id);
    const done = await this.options.access.events.change(
      this.atomic,
      (tx) => [tx.permissions.withdraw(id, holderId, now), tx.actions.settle(id, 'expired', now)],
      { type: 'permission.withdrawn', permission: permissionFacts(request), actor: holderId },
    );
    if (!done) throw missing();
    await this.writes.dropUploads(pendingUploads);
    return done[0];
  }

  /**
   * Ends a live permission the person gave or holds, keeping their reason if
   * they give one, as the `revoke_grant` tool does: a request is not a permission
   * (`grant_not_found`; withdrawing it is its own act), one already revoked answers
   * as it is, so a retry never looks live, and one that ended is `grant_expired`.
   */
  async revoke(
    userId: Id<'user'>,
    id: Id<'permission'>,
    reason?: string | null,
  ): Promise<Permission> {
    const { store } = this.options;
    const now = this.now();
    const permission = await store.get(id);
    if (
      !permission ||
      (permission.ownerId !== userId && permission.holderId !== userId) ||
      (permission.status !== 'approved' && permission.status !== 'revoked')
    )
      throw new AccessError('grant_not_found', 'no permission of yours has that ID');
    if (permission.status === 'revoked') return permission;
    if (
      (permission.validUntil && permission.validUntil <= now) ||
      (permission.once && permission.uses > 0)
    )
      throw new AccessError('grant_expired', 'this permission has already ended');
    // Ended, and nothing held waits on it, together with its event.
    const pendingUploads = await this.writes.pendingUploads(id);
    const done = await this.options.access.events.change(
      this.atomic,
      (tx) => [
        tx.permissions.revoke(id, userId, now, reason ?? null),
        tx.actions.settle(id, 'expired', now),
      ],
      {
        type: 'permission.revoked',
        permission: permissionFacts(permission),
        actor: userId,
        reason: reason ?? null,
      },
    );
    if (!done) throw new AccessError('not_found', 'no live permission of yours has that ID');
    // What its devices answered goes with it (D19), and the account keys it gave (D203).
    await this.writes.dropUploads(pendingUploads);
    await this.options.devices?.forget(id);
    await this.options.keys?.forget(id);
    if (permission.ownerId === permission.holderId && userId === permission.ownerId)
      await this.askFromNowOn(permission, now);
    return done[0];
  }

  /**
   * The person ended one of their own permissions (an app made before
   * D263 still offers it): their agents ask each time for that tool on its
   * accounts from now on, so asking again does not undo it, Auto (D264)
   * included. A stricter setting stays.
   */
  private async askFromNowOn(permission: Permission, now: Date): Promise<void> {
    const { store, access } = this.options;
    let capability: Capability<unknown>;
    try {
      capability = access.capability(permission.capability);
    } catch {
      return;
    }
    const tool = toolFor(capability, requestInput(capability, permission.terms));
    const settings = await store.toolSettings(permission.ownerId);
    for (const connectionId of permission.connectionIds)
      if (['allowed', 'auto'].includes(defaultOf(settings, connectionId, tool)))
        await store.setToolSetting(
          { userId: permission.ownerId, clientId: null, connectionId, tool: tool.id },
          'ask',
          now,
        );
  }

  /**
   * Ends now a live permission the owner gave someone else, without telling
   * them (D141): it ends as one that ran out does, with no reason, and makes
   * no news, so the holder sees it as ended by time. The owner's audit trail
   * records it as an earlier end. One already revoked answers as it is; one
   * that ended is `grant_expired`.
   */
  async endQuietly(ownerId: Id<'user'>, id: Id<'permission'>): Promise<Permission> {
    const { store } = this.options;
    const now = this.now();
    const permission = await store.get(id);
    if (
      !permission ||
      permission.ownerId !== ownerId ||
      permission.holderId === ownerId ||
      (permission.status !== 'approved' && permission.status !== 'revoked')
    )
      throw new AccessError('grant_not_found', 'no permission you gave someone has that ID');
    if (permission.status === 'revoked') return permission;
    if (
      (permission.validUntil && permission.validUntil <= now) ||
      (permission.once && permission.uses > 0)
    )
      throw new AccessError('grant_expired', 'this permission has already ended');
    const done = await this.options.access.events.change(
      this.atomic,
      (tx) => [
        // An end moves only while it is still ahead of the change, so the change is a moment before now.
        tx.permissions.endSooner(id, ownerId, now, new Date(now.getTime() - 1)),
        tx.actions.settle(id, 'expired', now),
      ],
      {
        type: 'permission.narrowed',
        permissionId: id,
        actor: ownerId,
        before: { valid_until: permission.validUntil?.toISOString() ?? null },
        after: { valid_until: now.toISOString(), ended_quietly: true },
        traceId: null,
      },
    );
    if (!done?.[0]) throw new AccessError('grant_expired', 'this permission has already ended');
    // Nothing held under it can be released, and what its devices answered goes with it.
    await this.options.executions?.expireHeld(id, null, now);
    await this.options.devices?.forget(id);
    await this.options.keys?.forget(id);
    return done[0];
  }

  /**
   * What a pending request would read from `connectionId`, one of its
   * owner's accounts, shown to the owner alone (the owner's preview). The
   * owner's choices are checked as approving checks them; left out, each
   * option's default. Nothing is logged, kept or told to the holder.
   */
  async preview(
    request: Permission,
    connectionId: Id<'connection'>,
    bindings?: Record<string, unknown> | null,
  ): Promise<PreviewResult> {
    const { access } = this.options;
    const capability = access.capability(request.capability);
    // An open range resolved as a call's would be.
    const asked = requestInput(capability, request.terms);
    const { input } = await callTerms(capability, asked, this.now());
    return access.preview({
      ownerId: request.ownerId,
      capability: request.capability,
      input,
      connectionId,
      // Approving a time outside the account's search window lets it be read (D249).
      outsideApproved: await access.outsideWindow(request.ownerId, capability.id, asked, {
        connectionIds: [connectionId],
      }),
      bindings:
        bindings && capability.bindings?.length ? checkBindings(capability, bindings) : null,
    });
  }

  /**
   * A permission no longer covers these accounts: what waits for a check on them expires, so it
   * can never be released or run. `before` is the permission as it was; a
   * held write that names no account was for every account it covered.
   */
  async dropped(before: Permission, removed: Id<'connection'>[]): Promise<void> {
    if (removed.length === 0) return;
    const now = this.now();
    await this.options.executions?.expireHeld(before.id, removed, now);
    const held = (await this.options.actions.list({ permissionId: before.id })).filter(
      (action) => action.status === 'pending_review' || awaitingDispatch(action),
    );
    if (held.length === 0) return;
    const serving = await this.options.connections.serving(before.ownerId, before.capability, {
      includeInactive: true,
    });
    const gone: Id<'action'>[] = [];
    for (const action of held) {
      const payload = await this.writes.payload(action);
      if (!payload) continue;
      const { account } = payload;
      const named =
        account === null
          ? null
          : serving.find(
              (c) => c.id === account || c.label.toLowerCase() === account.trim().toLowerCase(),
            );
      const on = account === null ? before.connectionIds : named ? [named.id] : null;
      if (!on || on.some((id) => removed.includes(id))) gone.push(action.id);
    }
    await this.options.actions.settle(before.id, 'expired', now, gone);
  }
}

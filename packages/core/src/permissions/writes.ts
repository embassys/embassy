/**
 * A held write: its sealed input and receipt, running it once someone
 * confirmed it, and what its state means for the call that asked for it.
 * The requests and reviews that decide a write are in `./requests.ts` and
 * `./write-reviews.ts`; this is only what they share.
 */
import { RUNNING_LAPSE_MS, type Action, type Permission, type Id } from '@embassys/storage';
import type { RunResult } from '../access.ts';
import { mint } from '../grant.ts';
import { AccessError } from '../errors.ts';
import {
  SEALED,
  writePayload,
  writeReceipt,
  type ActionRef,
  type StagedUploadRef,
  type WritePayload,
  type WriteReceipt,
} from '../sealed.ts';
import type { Box } from '../vault.ts';
import { accountsOf, actionStatus, statusOf } from './policy/terms.ts';
import { backoffMs, waitForAny } from '../decisions.ts';
import type { Clock } from './shared.ts';
import type { CallOutcome, Caller, Person, PermissionsOptions } from './types.ts';
import type { Uploads } from './uploads.ts';

export class Writes {
  private readonly options: Pick<PermissionsOptions, 'store' | 'actions' | 'access'>;
  private readonly clock: Clock;
  private readonly uploads: Uploads | undefined;
  /** A held write's input and account, bound to its permission and key. */
  readonly inputs: Box<WritePayload, ActionRef>;
  /** What a write that ran returned. */
  private readonly receipts: Box<WriteReceipt, ActionRef>;

  constructor(
    options: Pick<PermissionsOptions, 'store' | 'actions' | 'access' | 'vault'>,
    clock: Clock,
    uploads?: Uploads,
  ) {
    this.options = options;
    this.clock = clock;
    this.uploads = uploads;
    this.inputs = options.vault.box(SEALED.writeInput, writePayload);
    this.receipts = options.vault.box(SEALED.writeReceipt, writeReceipt);
  }

  /**
   * A held write's input and account, while it is kept (until it runs, is
   * refused or lapses); null after. Read from the store only here (D117).
   */
  async payload(action: Action): Promise<WritePayload | null> {
    const sealed = await this.options.actions.input(action.id);
    return sealed ? this.inputs.open(sealed, action) : null;
  }

  /**
   * Runs a held write the owner confirmed, under its permission, and records
   * how it went; `approvedBy` is whoever confirmed it on its review, if anyone.
   * The provider gets the write's ID as its idempotency key, and an answer
   * that leaves unclear whether the provider acted (a timeout, a 5xx, an
   * answer it cannot read, a crash) ends the write `unknown`, never `failed`:
   * it is never sent again on its own (D244).
   */
  async run(
    held: Action,
    permission: Permission,
    approvedBy?: Id<'user'>,
    choice?: { account?: string | undefined; bindings?: Record<string, unknown> | undefined },
  ): Promise<Action> {
    const { actions, store, access } = this.options;
    const now = () => this.clock.now();
    let updatedSealed: string | undefined;
    if (choice && (choice.account !== undefined || choice.bindings !== undefined)) {
      const current = await this.payload(held);
      if (current) {
        const merged: WritePayload = {
          ...current,
          ...(choice.account !== undefined ? { account: choice.account } : {}),
          ...(choice.bindings !== undefined ? { bindings: choice.bindings } : {}),
        };
        updatedSealed = await this.inputs.seal(merged, held);
      }
    }
    const started = await actions.start(held.id, held.ownerId, now(), updatedSealed);
    const payload = started ? await this.payload(started) : null;
    if (!started || !payload)
      throw new AccessError('review_already_decided', `this write is ${actionStatus(held, now())}`);
    const audited = { input: payload.input, connectionIds: accountsOf(payload, permission) };
    if (approvedBy) await access.events.write(started, 'approved', audited, { actor: approvedBy });
    await access.events.write(started, 'dispatched', audited);
    const finish = async (
      outcome:
        | { status: 'succeeded'; receipt: Record<string, unknown> }
        | { status: 'failed' | 'unknown'; error: string },
    ) => {
      const finished = await actions.finish(held.id, outcome);
      if (finished) await access.events.write(finished, outcome.status, audited);
      if (outcome.status !== 'unknown' && payload.uploads?.length)
        await this.uploads?.dropBytes(payload.uploads);
      return finished ?? started;
    };
    if (!(await store.use(permission.id, now())))
      return finish({ status: 'failed', error: 'permission_inactive' });
    const resolvedUploads =
      payload.uploads?.length && this.uploads
        ? this.uploads.toResolved(payload.uploads, held.holderId)
        : undefined;
    let result: RunResult;
    try {
      result = await access.run(
        mint({ kind: 'permission', permission, accounts: permission.connectionIds }),
        {
          actor: held.requestedBy ?? 'app',
          capability: held.capability,
          input: payload.input,
          account: payload.account ?? undefined,
          ...(payload.bindings ? { bindings: payload.bindings } : {}),
          operationId: held.id,
          // Logged as the server's own approval when Auto approved it and
          // nobody had to (D264); one the person approved is theirs.
          ...(held.auto?.approved && !approvedBy ? { auto: held.auto } : {}),
          ...(resolvedUploads ? { uploads: resolvedUploads } : {}),
        },
      );
    } catch (error) {
      const reason = error instanceof AccessError ? error.reason : 'error';
      await finish({ status: unclear(reason) ? 'unknown' : 'failed', error: reason });
      if (error instanceof AccessError) return (await actions.get(held.id)) ?? started;
      throw error;
    }
    return finish({ status: 'succeeded', receipt: await this.receiptOf(result, held) });
  }

  private async receiptOf(result: RunResult, held: Action): Promise<Record<string, unknown>> {
    return {
      sealed: await this.receipts.seal({ output: result.output, accounts: result.accounts }, held),
    };
  }

  /**
   * For the server's job (D244): writes still `running` long after they were
   * sent are taken to have lost their process and become `unknown`; then
   * each `unknown` write that keeps its input is asked of its provider by its
   * operation ID, where its connector can (`Capability.reconcile`). Found, it
   * `succeeded` with what the provider has; not there, it `failed`
   * (`not_done`), so asking again sends it anew; otherwise it stays unknown
   * for the next run. Nothing is ever sent again here. Returns how many writes
   * lapsed and how many were resolved.
   */
  async reconcile(limit = 100): Promise<{ lapsed: number; resolved: number }> {
    const { actions, store, access } = this.options;
    const now = this.clock.now();
    const lapsed = await actions.lapse(new Date(now.getTime() - RUNNING_LAPSE_MS), limit);
    for (const action of lapsed) {
      const payload = await this.payload(action).catch(() => null);
      const permission = await store.get(action.permissionId);
      await access.events.write(action, 'unknown', {
        input: payload?.input ?? null,
        connectionIds: payload && permission ? accountsOf(payload, permission) : [],
      });
    }
    let resolved = 0;
    for (const action of await actions.unresolved(limit)) {
      const [payload, permission] = await Promise.all([
        this.payload(action).catch(() => null),
        store.get(action.permissionId),
      ]);
      if (!payload || !permission) continue;
      let found: RunResult | null | undefined;
      try {
        found = await access.reconcile(
          mint({ kind: 'permission', permission, accounts: permission.connectionIds }),
          {
            actor: action.requestedBy ?? 'app',
            capability: action.capability,
            input: payload.input,
            account: payload.account ?? undefined,
            ...(payload.bindings ? { bindings: payload.bindings } : {}),
            operationId: action.id,
          },
        );
      } catch {
        // The provider or the account cannot say now; the next run asks again.
        continue;
      }
      if (found === undefined) continue;
      const outcome =
        found === null
          ? ({ status: 'failed', error: 'not_done' } as const)
          : ({ status: 'succeeded', receipt: await this.receiptOf(found, action) } as const);
      const done = await actions.resolve(action.id, outcome);
      if (!done) continue;
      resolved++;
      await access.events.write(done, outcome.status, {
        input: payload.input,
        connectionIds: accountsOf(payload, permission),
      });
    }
    return { lapsed: lapsed.length, resolved };
  }

  /** What a write's state means for the call that asked for it. */
  async outcome(
    action: Action,
    request: Permission,
    owner: Person,
    created: boolean,
  ): Promise<CallOutcome> {
    const now = this.clock.now();
    const asked = statusOf(request, now);
    switch (actionStatus(action, now)) {
      case 'succeeded': {
        const receipt = await this.receipts.open(
          (action.receipt as { sealed: string }).sealed,
          action,
        );
        return {
          status: 'succeeded',
          owner,
          result: { accounts: receipt.accounts, skipped: [], output: receipt.output },
          permission: request,
          action,
        };
      }
      case 'pending_review':
        return asked === 'pending'
          ? { status: 'waiting', owner, request, created }
          : { status: 'pending_review', owner, request, action, created };
      case 'running':
        return { status: 'running', owner, request, action, created };
      case 'rejected':
        return asked === 'denied'
          ? { status: 'declined', owner, request, action }
          : { status: 'rejected', owner, request, action };
      case 'failed':
        return { status: 'failed', owner, request, action };
      case 'unknown':
        return { status: 'unknown', owner, request, action };
      case 'expired':
        if (asked === 'withdrawn' || asked === 'expired')
          return { status: asked, owner, request, action };
        if (asked === 'denied') return { status: 'declined', owner, request, action };
        if (asked === 'revoked') return { status: 'permission_inactive', owner, request, action };
        return { status: 'expired', owner, request, action };
    }
  }

  /**
   * Holds a write's call open briefly in case the owner confirms or approves
   * now, checking as a read's call does (D135).
   */
  async waitFor(
    action: Action,
    request: Permission,
    owner: Person,
    created: boolean,
    caller: Caller,
    signal: AbortSignal | undefined,
  ): Promise<CallOutcome> {
    const { store, actions } = this.options;
    const { clock } = this;
    const deadline = clock.now().getTime() + clock.waitMs;
    let outcome = await this.outcome(action, request, owner, created);
    if (!held(outcome)) return outcome;
    if (clock.waitMs > 0 && !(await clock.mayHold(caller))) return outcome;
    for (let round = 0; clock.now().getTime() < deadline && !signal?.aborted; round++) {
      // The write and the request it waits under are decided apart.
      await waitForAny(clock.decisions, [action.id, request.id], {
        pollMs: backoffMs(round),
        deadline,
        signal,
      });
      const [current, permission] = await Promise.all([
        actions.get(action.id),
        store.get(request.id),
      ]);
      outcome = await this.outcome(current ?? action, permission ?? request, owner, created);
      if (!held(outcome)) return outcome;
    }
    return outcome;
  }
  /** Returns upload references attached to any pending writes under `permissionId`. */
  async pendingUploads(permissionId: Id<'permission'>): Promise<StagedUploadRef[]> {
    if (!this.uploads) return [];
    const pending = (await this.options.actions.list({ permissionId })).filter(
      (a) => a.status === 'pending_review',
    );
    const refs: StagedUploadRef[] = [];
    for (const action of pending) {
      const payload = await this.payload(action);
      if (payload?.uploads?.length) refs.push(...payload.uploads);
    }
    return refs;
  }

  /** Deletes stored bytes for uploads attached to writes that will never run. */
  async dropUploads(refs: readonly StagedUploadRef[]): Promise<void> {
    await this.uploads?.dropBytes(refs);
  }
}

/** Whether a write's call is still waiting on someone. */
function held(outcome: CallOutcome): boolean {
  return ['waiting', 'pending_review', 'running'].includes(outcome.status);
}

/**
 * Failures after which the provider may still have acted: no answer in
 * time, a 5xx, an answer the connector could not read or that was too large,
 * or anything that was not a connector's own refusal (D244). A refusal before
 * or by the provider (no scope, a 4xx, rate limited, the account to
 * reconnect) means it did nothing.
 */
const UNCLEAR = new Set([
  'temporarily_unavailable',
  'invalid_response',
  'response_too_large',
  'error',
]);

function unclear(reason: string): boolean {
  return UNCLEAR.has(reason);
}

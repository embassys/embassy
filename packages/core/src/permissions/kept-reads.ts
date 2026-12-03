/**
 * Reads kept for 10 minutes (D29), as the holder's assistant gets them
 * again: a held read as it stands, and one record of a kept read opened in
 * full (`get_record_details`), always under the permission it ran under
 * while that still covers it.
 */
import { unlockOf, type AgentUnlock } from '../account-locks.ts';
import type { Capability } from '@embassys/connector-sdk';
import type { Execution, Permission, Id } from '@embassys/storage';
import type { KeptRef, RunResult } from '../access.ts';
import { AccessError } from '../errors.ts';
import { mint, type Authorized } from '../grant.ts';
import type { Checks, Gate, Refusal } from './gate.ts';
import type { CallOutcome, Caller, OwnLeftOut, Person, PermissionsOptions } from './types.ts';

/** A kept read checked for the caller (`KeptReads.keptRead`). */
export interface KeptRead {
  read: Execution;
  owner: Person;
  capability: Capability<unknown>;
  permission: Permission | null;
  inactive?: Permission;
  /** The holder no longer lets this assistant use the permission. */
  refused?: { reason: Refusal; request: Permission; own?: OwnLeftOut | undefined };
  /** Who checks what it gets now, before it gets it. */
  checks?: Checks;
  /**
   * What it is read again under (D105): the owner's own grant for a read of
   * their own accounts, the permission's while it still covers the read;
   * none when it may not be read again.
   */
  grant?: Authorized;
}

/** The grant a kept read is read again under, from the permission that still covers it. */
export function keptGrant(read: Execution, permission: Permission | null): Authorized | undefined {
  if (permission)
    return mint({ kind: 'permission', permission, accounts: permission.connectionIds });
  return read.permissionId ? undefined : mint({ kind: 'owner', ownerId: read.ownerId });
}

export class KeptReads {
  private readonly options: Pick<PermissionsOptions, 'store' | 'executions' | 'access' | 'people'>;
  private readonly gate: Gate;

  constructor(
    options: Pick<PermissionsOptions, 'store' | 'executions' | 'access' | 'people'>,
    gate: Gate,
  ) {
    this.options = options;
    this.gate = gate;
  }

  /**
   * A kept read of the caller's assistant, checked before
   * anything reads from it again: the same person and assistant, and, under a
   * permission, that it still covers the read (else `inactive`, the request
   * to report). For `get_record_details` and other tools that read a kept
   * record again, such as an attachment; `Access.record`, `onRecord` and
   * `matches` then read and check the record.
   */
  async keptRead(
    caller: Caller,
    executionId: Id<'execution'>,
    options: { file?: boolean } = {},
  ): Promise<KeptRead> {
    const { executions, access, people, store } = this.options;
    const read = executions ? await executions.get(executionId) : null;
    const missing = () =>
      new AccessError('execution_not_found', 'no read of yours has that execution_id');
    // A read the holder has not confirmed (Ask me) was never released.
    if (
      !read ||
      read.holderId !== caller.userId ||
      read.clientId !== caller.clientId ||
      read.review === 'pending' ||
      read.review === 'rejected' ||
      read.review === 'expired'
    )
      throw missing();
    const capability = access.capability(read.capability);
    const owner = await people.get(read.ownerId);
    if (!owner) throw missing();
    if (!read.permissionId)
      return { read, owner, capability, permission: null, grant: keptGrant(read, null) };
    const request = await store.get(read.permissionId);
    if (!request) throw missing();
    // A read Auto approved opens its records as it ran, without asking (D264);
    // a file in one never: on a tool set to Auto, an attachment asks.
    const approved = read.auto?.approved && !options.file ? read.auto : undefined;
    const gate = await this.gate.assistantOn(
      request,
      caller,
      read.kept?.parts.map((part) => part.connectionId),
      read.kept?.input,
      approved ? async () => approved : undefined,
    );
    if ('refused' in gate)
      return {
        read,
        owner,
        capability,
        permission: null,
        refused: { reason: gate.refused, request, own: gate.own },
      };
    if (!read.kept) return { read, owner, capability, permission: null };
    const permission = await this.gate.still(
      read.permissionId,
      owner.id,
      caller,
      capability,
      read.kept.input,
    );
    return permission
      ? {
          read,
          owner,
          capability,
          permission,
          checks: gate.checks,
          grant: keptGrant(read, permission),
        }
      : { read, owner, capability, permission: null, inactive: request };
  }

  /** A read held for someone to check, as the call that follows it sees it. */
  async heldRead(
    execution: Execution,
    permission: Permission,
    owner: Person,
    signal: AbortSignal | undefined,
    unlock?: AgentUnlock,
  ): Promise<CallOutcome> {
    const ref: KeptRef = { id: execution.id, expiresAt: execution.expiresAt, details: null };
    const checkedBy = execution.reviewerId === execution.holderId ? 'holder' : 'owner';
    if (execution.review === 'pending')
      return {
        status: 'pending_review',
        owner,
        request: permission,
        execution: ref,
        created: false,
        checkedBy,
      };
    if (execution.review === 'rejected')
      return { status: 'rejected', owner, request: permission, execution: ref, checkedBy };
    try {
      return {
        status: 'succeeded',
        owner,
        result: await this.options.access.recall(
          keptGrant(execution, permission)!,
          execution,
          signal,
          unlock,
        ),
        permission,
      };
    } catch (error) {
      if (error instanceof AccessError && error.reason === 'result_expired')
        return { status: 'result_expired', owner, request: permission };
      throw error;
    }
  }

  /**
   * Opens one record of a read the caller's assistant got (`get_record_details`),
   * only from that read, under the permission it ran under while
   * it still covers it, and never a provider ID the caller gives. A record the
   * read returned in full returns the read; one opened before returns that.
   */
  async details(
    caller: Caller,
    executionId: Id<'execution'>,
    recordIndex: number,
    options: { signal?: AbortSignal | undefined; traceId?: string | undefined } = {},
  ): Promise<{ capability: string; outcome: CallOutcome }> {
    const { executions, access } = this.options;
    const { read, owner, capability, permission, inactive, refused, checks, grant } =
      await this.keptRead(caller, executionId);
    if (!capability.keep?.details) throw new AccessError('details_not_shared', capability.id);
    if (refused)
      return {
        capability: capability.id,
        outcome: this.gate.refusedOutcome(refused, owner, refused.request),
      };
    if (inactive)
      return {
        capability: capability.id,
        outcome: { status: 'permission_inactive', owner, request: inactive },
      };
    const { full } = await access.record(read, recordIndex);
    // Kept, and neither refused nor inactive: it is read again under its grant.
    const under = grant!;
    const done = (result: RunResult) => ({
      capability: capability.id,
      outcome: { status: 'succeeded', owner, result, permission } satisfies CallOutcome,
    });
    if (read.parentId || full)
      return done(await access.recall(under, read, options.signal, unlockOf(caller)));
    const opened = await executions!.opened(read.id, recordIndex);
    // Opened before: as it was decided, when someone checks it.
    if (opened && permission && opened.review !== null)
      return {
        capability: capability.id,
        outcome: await this.heldRead(opened, permission, owner, options.signal),
      };
    if (opened) return done(await access.recall(under, opened, options.signal, unlockOf(caller)));
    const result = await access.open(under, read, recordIndex, {
      actor: caller.clientId,
      unlock: unlockOf(caller),
      clientId: caller.clientId,
      traceId: options.traceId,
      signal: options.signal,
      review: checks ?? undefined,
      ...(read.auto?.approved && !checks ? { auto: read.auto } : {}),
    });
    // Held for the holder (Ask me) or the owner, as the read itself would be.
    if (checks && permission && result.execution)
      return {
        capability: capability.id,
        outcome: {
          status: 'pending_review',
          owner,
          request: permission,
          execution: result.execution,
          created: true,
          checkedBy: checks.reviewerId === caller.userId ? 'holder' : 'owner',
        },
      };
    return done(result);
  }
}

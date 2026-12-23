/**
 * Pure decisions over permissions and their terms: where a request or a
 * held write stands, which of several permissions a call runs under, whether
 * one can be asked for longer, and the owner's choices on approving.
 */
import type { Capability, RecordParts } from '@embassys/connector-sdk';
import type {
  Action,
  ActionStatus,
  Execution,
  Permission,
  Id,
  PermissionTerms,
} from '@embassys/storage';
import { parseId } from '@embassys/storage';
import { leftOut } from '../../access.ts';
import { canonical, digest } from '../../canonical.ts';
import { AccessError } from '../../errors.ts';
import type { WritePayload } from '../../sealed.ts';
import type { Decision } from '../types.ts';

/** `expired` for a request that lapsed unanswered, otherwise the stored status. */
export function statusOf(permission: Permission, now: Date): Permission['status'] {
  return permission.status === 'pending' && permission.requestExpiresAt <= now
    ? 'expired'
    : permission.status;
}

/** Approval and dispatch can be separate calls for a protected account. */
export function awaitingDispatch(action: Action): boolean {
  return action.status === 'running' && action.dispatchedAt === null;
}

/** Until dispatch, the review deadline still applies. */
export function actionStatus(action: Action, now: Date): ActionStatus {
  return (action.status === 'pending_review' || awaitingDispatch(action)) &&
    action.reviewExpiresAt <= now
    ? 'expired'
    : action.status;
}

/** The permission a request for longer extends, or null. */
export function extendsOf(permission: Permission): Id<'permission'> | null {
  return parseId('permission', permission.terms.extends);
}

/**
 * Whether the holder may ask for this permission for longer:
 * someone else's live permission with an end, not one-time and not a write,
 * whose request carries its first message or event, which approving would
 * send again.
 */
export function extendable(
  permission: Permission,
  capability: Pick<Capability<unknown>, 'effect'>,
  now: Date,
): boolean {
  return (
    permission.ownerId !== permission.holderId &&
    permission.status === 'approved' &&
    permission.validUntil !== null &&
    permission.validUntil > now &&
    !permission.once &&
    capability.effect !== 'write'
  );
}

/**
 * Of several live permissions that each cover a call, the one it runs under,
 * one that runs at once (no Ask me for this assistant), then an
 * ongoing one over a one-time one, then the one that ends soonest, then the
 * oldest. Each is used on its own terms, never combined.
 */
export function pick(
  candidates: Permission[],
  asks: Set<string> = new Set(),
  effect: 'read' | 'write' = 'read',
): Permission[] {
  const end = (p: Permission) => p.validUntil?.getTime() ?? Number.POSITIVE_INFINITY;
  // Checked before the assistant gets it: Ask me, or the owner's check on each result.
  const checked = (p: Permission) =>
    Number(asks.has(p.id) || (effect === 'read' && p.terms.before_release === true));
  return [...candidates].sort(
    (a, b) =>
      // One that runs at once, with no check by either person, first.
      checked(a) - checked(b) ||
      Number(a.once) - Number(b.once) ||
      end(a) - end(b) ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

/** A digest of a write's inputs, as the owner read them on the request page (`terms.reviewed_digest`). */
export function inputDigest(capability: string, input: Record<string, unknown>): Promise<string> {
  return digest(`${capability}\n${canonical(input)}`);
}

/**
 * Whether a write with these inputs is the first one the owner approved on the
 * request page, left for the assistant's next call to run without asking again:
 * an exact write, or one over several accounts (`terms.reviewed_digest`).
 */
export function reviewedFirst(inputs: string) {
  return (permission: Permission | null): boolean =>
    permission !== null &&
    permission.status === 'approved' &&
    permission.uses === 0 &&
    permission.terms.reviewed_digest === inputs;
}

/** Whether a permission lets its holder download attachments: allowed, and the part shared. */
export function downloadsShared(parts: RecordParts, permission: Permission): boolean {
  return (
    permission.terms.attachment_downloads === true &&
    !leftOut(parts, permission.terms).includes('attachments')
  );
}

/** The accounts a write may run on, for the audit trail: the one it names, else its permission's. */
export const accountsOf = (payload: Pick<WritePayload, 'account'>, permission: Permission) =>
  payload.account ? [payload.account] : permission.connectionIds;

/** Where a kept read lists the record with this provider ID, as a record index; null when it does not. */
export function listedAt(read: Execution, id: string): number | null {
  const kept = read.kept;
  if (!kept) return null;
  const index = kept.order.findIndex(([p, i]) => kept.parts[p]?.ids[i] === id);
  return index === -1 ? null : index;
}

/**
 * The owner's choices checked against a capability's options: every option given, nothing else, a list of 1
 * to `max` different IDs of 1 to 512 characters, a choice among its values.
 * An ID with a control character is refused with the code the option
 * declares (`BindingOption.invalid`).
 */
export function checkBindings(
  capability: Capability<unknown>,
  value: unknown,
): Record<string, unknown> {
  const options = capability.bindings ?? [];
  const refused = () =>
    new AccessError('owner_binding_required', 'choose every option this permission needs');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw refused();
  const given = value as Record<string, unknown>;
  if (Object.keys(given).some((key) => !options.some((o) => o.name === key))) throw refused();
  for (const option of options) {
    const chosen = given[option.name];
    if (option.type === 'choice') {
      if (typeof chosen !== 'string' || !option.choices.includes(chosen)) throw refused();
      continue;
    }
    if (
      !Array.isArray(chosen) ||
      chosen.length < 1 ||
      chosen.length > option.max ||
      new Set(chosen).size !== chosen.length ||
      !chosen.every((id) => typeof id === 'string' && id.length >= 1 && id.length <= 512)
    )
      throw refused();
  }
  for (const option of options) {
    if (option.type !== 'list') continue;
    // oxlint-disable-next-line no-control-regex -- refusing control characters is the point.
    if ((given[option.name] as string[]).some((id) => /[\u0000-\u001f]/.test(id)))
      throw new AccessError(option.invalid, `a ${option.name} ID is not valid`);
  }
  return given;
}

/** `terms.bindings` and `terms.account_bindings` for an approval, checked. */
export function ownerBindings(
  capability: Capability<unknown>,
  decision: Decision,
  chosen: string[],
): Pick<PermissionTerms, 'bindings' | 'account_bindings'> {
  if (!capability.bindings?.length) return {};
  const bindings = checkBindings(capability, decision.bindings ?? {});
  const perAccount = decision.accountBindings ?? {};
  if (Object.keys(perAccount).some((id) => !chosen.includes(id)))
    throw new AccessError(
      'account_bindings_invalid',
      'account_bindings names an account this permission does not cover',
    );
  const accounts = Object.fromEntries(
    Object.entries(perAccount).map(([id, value]) => [id, checkBindings(capability, value)]),
  );
  return { bindings, ...(Object.keys(accounts).length ? { account_bindings: accounts } : {}) };
}

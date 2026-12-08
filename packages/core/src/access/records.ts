import {
  ConnectorError,
  type Capability,
  type RecordList,
  type RecordParts,
} from '@embassys/connector-sdk';
import type { Connection, Id, PermissionTerms } from '@embassys/storage';
import { canonical, digest } from '../canonical.ts';
import { AccessError } from '../errors.ts';
import { labelRecords } from '../untrusted.ts';
import type { AccountRef, AccountWindow, RunRequest } from './types.ts';

export function count(list: RecordList | undefined, output: unknown): number | null {
  if (list) return recordsOf(list, output).length;
  return typeof output === 'object' && output !== null ? 1 : null;
}

/** The size of an output as JSON, in bytes. */
export function size(output: unknown): number {
  return new TextEncoder().encode(JSON.stringify(output) ?? '').length;
}

/** The records of an output, by its list's field. */
export function recordsOf(list: RecordList, output: unknown): Record<string, unknown>[] {
  const value = (output as Record<string, unknown>)[list.records];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

export function without(
  record: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !fields.includes(k)));
}

/**
 * The record fields of the parts a permission leaves out (`terms.returned_fields`,
 * the client API's names), given the parts of the capability's kind (`ConnectorRegistry.parts`):
 * none when it shares every part, or for the owner's own calls.
 */
export function leftOut(parts: RecordParts, terms: PermissionTerms | undefined): string[] {
  const shared = terms?.returned_fields;
  if (!shared) return [];
  return Object.entries(parts).flatMap(([part, fields]) =>
    shared.includes(part) ? [] : [...fields],
  );
}

/**
 * A merged output as it leaves: each record without the fields the list keeps
 * out of sight, or the parts the permission leaves out.
 */
export function shown(
  list: RecordList,
  input: unknown,
  output: Record<string, unknown>,
  omitted: string[] = [],
) {
  const hidden = [...(list.hidden?.((input ?? {}) as Record<string, unknown>) ?? []), ...omitted];
  if (!hidden.length) return output;
  return {
    ...output,
    [list.records]: recordsOf(list, output).map((record) => without(record, hidden)),
  };
}

export const digestOf = (value: unknown) => digest(canonical(value));

/** Whether a read is held for someone to check, as `keep` holds it: by the holder, the owner or both. */
export function holds(request: RunRequest): boolean {
  return !!request.keep && (request.keep.review === true || request.ownerChecks === true);
}

/** The accounts of a read that kept to their search window, for its result (D249). */
export function kept(request: RunRequest, rows: Connection[]): { windows?: AccountWindow[] } {
  const windows = rows.flatMap((row) => {
    const days = request.windows?.get(row.id);
    return days ? [{ ...ref(row), from: days.from, to: days.to }] : [];
  });
  return windows.length ? { windows } : {};
}

export function ref(row: Connection): AccountRef {
  return { id: row.id, connector: row.connector, label: row.label };
}

/**
 * The owner's choices for one account: those approved for it
 * (`terms.account_bindings`), else those for every account (`terms.bindings`),
 * else, on the owner's own calls, each option's default.
 */
export function bindingsFor(
  capability: Capability<unknown>,
  connectionId: Id<'connection'>,
  terms: PermissionTerms | undefined,
): Record<string, unknown> {
  const options = capability.bindings ?? [];
  if (options.length === 0) return {};
  const chosen = terms?.account_bindings?.[connectionId] ?? terms?.bindings ?? {};
  return Object.fromEntries(options.map((o) => [o.name, chosen[o.name] ?? o.default]));
}

export function asFailure(error: unknown): AccessError | null {
  if (error instanceof AccessError) return error;
  if (error instanceof ConnectorError)
    return new AccessError(error.reason, error.detail, { retryAfter: error.retryAfter });
  return null;
}

export function changed(): AccessError {
  return new AccessError('review_content_changed', 'the results changed since they were read');
}

export function names(rows: Connection[]): string {
  return rows.map((row) => row.label).join(', ');
}

/** The accounts to name one of, the `accounts` an `account_required` refusal carries. */
export function choices(rows: Connection[]): {
  accounts: { account_id: string; account: string }[];
} {
  return { accounts: rows.map((row) => ({ account_id: row.id, account: row.label })) };
}

/** Why an account was left out, in the reason codes the client API uses. */
export function skipReason(reason: string): string {
  return reason === 'reconnect_required' ? 'connection_inactive:needs_reauth' : reason;
}

/** The sentence naming the accounts a read left out, for the result's `note`. */
export function skippedNote(
  skipped: { account: string; account_id: string; reason: string }[],
): string {
  const names = skipped.map((s) => s.account || s.account_id).join(', ');
  return (
    `Results from ${names} are not included (${skipped.map((s) => s.reason).join(', ')}). ` +
    "The other accounts' results are complete for this page. Try again later to include the " +
    'missing account; do not ask the owner for a new permission because of this.'
  );
}

/** Each account's next page token in a list read's outputs, by connection ID. */
export function positionsOf(
  list: RecordList,
  answered: { row: Connection; output: unknown }[],
): Record<string, string> {
  const next: Record<string, string> = {};
  if (!list.cursor) return next;
  for (const { row, output } of answered) {
    const value = (output as Record<string, unknown>)[list.cursor.output];
    if (typeof value === 'string') next[row.id] = value;
  }
  return next;
}

/** Orders by an ISO 8601 date or date-time when both parse, else as text. */
export function compare(a: unknown, b: unknown): number {
  const x = typeof a === 'string' ? Date.parse(a) : Number.NaN;
  const y = typeof b === 'string' ? Date.parse(b) : Number.NaN;
  if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  const text = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return text(a).localeCompare(text(b));
}

/**
 * Combines the outputs of a list read: records tagged with their account and
 * ordered, the other fields from the first account, and `cursor`, the one
 * sealed cursor that carries each account's own (`next`).
 */
export function mergeRecords(
  list: RecordList,
  answered: { row: Connection; output: unknown }[],
  extra: { skipped?: (AccountRef & { reason: string })[] },
  cursor: string | null,
): Record<string, unknown> {
  const outputs = answered.map(({ row, output }) => ({
    row,
    output: output as Record<string, unknown>,
  }));
  const records: Record<string, unknown>[] = outputs.flatMap(({ row, output }) =>
    ((output[list.records] as Record<string, unknown>[] | undefined) ?? []).map((record) => ({
      ...record,
      account: row.label,
      account_id: row.id,
    })),
  );
  if (list.orderBy && outputs.length > 1) {
    const key = list.orderBy;
    const of = typeof key === 'function' ? key : (record: Record<string, unknown>) => record[key];
    const sign = list.descending ? -1 : 1;
    records.sort((a, b) => sign * compare(of(a), of(b)));
  }
  const merged: Record<string, unknown> = { ...outputs[0]!.output, [list.records]: records };
  if (list.cursor) merged[list.cursor.output] = cursor;
  if (extra.skipped?.length) {
    const skipped = extra.skipped.map((s) => ({
      account: s.label,
      account_id: s.id,
      reason: skipReason(s.reason),
    }));
    merged.skipped_accounts = skipped;
    merged.note = skippedNote(skipped);
  }
  return labelRecords(merged, list.records);
}

/**
 * Embassy's tool results in the shapes the card reads.
 *
 * The card in `app/` is the same card the Embassys apps' hosted service serves,
 * copied as it is, so hosts show the same card for either (docs/compatibility.md).
 * It reads one result envelope: `data.records` with `time{}`, `view.kind`, `owner{handle,
 * display_name}`, and failures as statuses rather than errors. Embassy's
 * tools return that envelope too, and it passes through unchanged. This module
 * still turns Embassy's older fields (`events`, `messages`, `documents`,
 * `nextCursor`, `skippedAccounts`, `owner{email, username, name}`, `isError`
 * with a reason) into it, in the card's `unpack`, for results a host kept from
 * before; it can go once no host shows those.
 */
import type { SharedRecord, ToolResult } from '../app/types.ts';

type Value = Record<string, unknown>;

const isObject = (value: unknown): value is Value =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** Embassy's person (`email`, `username`, `name`) as the card's (`handle`, `display_name`). */
export function person(value: unknown): { handle?: string; display_name?: string } | undefined {
  if (!isObject(value)) return undefined;
  if ('handle' in value || 'display_name' in value) return value;
  const handle = text(value.username);
  const name = text(value.name) ?? (handle ? undefined : text(value.email));
  return { ...(handle ? { handle } : {}), ...(name ? { display_name: name } : {}) };
}

/**
 * An Embassy calendar event as the card's event record. Its fields are the
 * card's already (`time{}`, `meeting_url`); the account it came from is renamed.
 */
export function eventRecord(event: Value): SharedRecord {
  const { account, accountId, ...record } = event;
  return {
    ...record,
    ...(text(account) ? { account: text(account) } : {}),
    ...(text(accountId) ? { account_id: text(accountId) } : {}),
  } as SharedRecord;
}

/** An Embassy email (Gmail) as the card's email record. */
export function emailRecord(message: Value): SharedRecord {
  const address = text(message.from);
  const name = text(message.fromName);
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  return {
    id: message.id,
    from: name && address ? `${name} <${address}>` : (address ?? name),
    to: strings(message.to),
    cc: strings(message.cc),
    subject: text(message.subject),
    received_at: text(message.date),
    snippet: text(message.snippet),
    // A body left for later is not an empty one: the card says "no message body" only for "".
    ...(typeof message.body === 'string' ? { body_text: message.body } : {}),
    attachments: Array.isArray(message.attachments)
      ? message.attachments.filter(isObject).map((a) => ({
          filename: text(a.filename),
          media_type: text(a.mimeType),
          size_bytes: typeof a.size === 'number' ? a.size : null,
        }))
      : [],
    ...(text(message.link) ? { url: text(message.link) } : {}),
    ...(text(message.account) ? { account: text(message.account) } : {}),
  };
}

/** Why an account was left out, in the codes the card explains. */
function skipReason(reason: unknown): unknown {
  return reason === 'reconnect_required' ? 'connection_inactive:needs_reauth' : reason;
}

/** The fields a successful read or write puts in the envelope's `data` and `view`. */
function succeeded(value: Value): Value {
  const {
    events,
    messages,
    documents,
    nextCursor,
    skippedAccounts,
    from,
    to,
    event,
    owner,
    status,
    review_id: reviewId,
    record_details: recordDetails,
    ...rest
  } = value;
  const skipped = Array.isArray(skippedAccounts)
    ? skippedAccounts.filter(isObject).map((s) => ({
        account: s.account,
        account_id: s.accountId,
        reason: skipReason(s.reason),
      }))
    : undefined;
  const common = {
    ...rest,
    status,
    stage: 'complete',
    terminal: true,
    owner: person(owner),
    ...(text(reviewId) ? { execution_id: reviewId } : {}),
  };
  if (Array.isArray(events)) {
    const all = events.filter(isObject);
    return {
      ...common,
      data: {
        records: all.map(eventRecord),
        next_cursor: nextCursor ?? null,
        ...(skipped?.length ? { skipped_accounts: skipped } : {}),
      },
      view: {
        kind: 'calendar.events',
        ...(text(from) && text(to) ? { window: { start: from, end: to } } : {}),
      },
    };
  }
  if (Array.isArray(messages)) {
    return {
      ...common,
      data: {
        records: messages.filter(isObject).map(emailRecord),
        next_cursor: nextCursor ?? null,
        ...(skipped?.length ? { skipped_accounts: skipped } : {}),
      },
      view: {
        kind: 'email.search',
        ...(Array.isArray(recordDetails) ? { record_details: recordDetails } : {}),
      },
    };
  }
  if (Array.isArray(documents)) {
    // The card's document records already: id, title, url, modified_at, body_text.
    return {
      ...common,
      data: {
        records: documents.filter(isObject),
        next_cursor: nextCursor ?? null,
        ...(skipped?.length ? { skipped_accounts: skipped } : {}),
      },
      view: {
        kind: 'documents.search',
        ...(Array.isArray(recordDetails) ? { record_details: recordDetails } : {}),
      },
    };
  }
  if (isObject(event)) {
    return {
      ...common,
      data: { status: 'created', event_id: event.id, written: eventRecord(event) },
      view: { kind: 'calendar.create_event' },
    };
  }
  return {
    ...common,
    data: { ...rest, ...(skipped?.length ? { skipped_accounts: skipped } : {}) },
    view: {},
  };
}

const STAGES: Record<string, string> = {
  waiting: 'permission',
  declined: 'permission',
  withdrawn: 'permission',
  expired: 'permission',
  permission_inactive: 'permission',
  pending_review: 'action_review',
  running: 'execution',
  rejected: 'complete',
  failed: 'complete',
  unknown: 'complete',
};

/** A request's state: the card's stage, its owner and, for a write, its review as the execution. */
function pending(value: Value): Value {
  const status = String(value.status);
  return {
    ...value,
    stage: value.stage ?? STAGES[status],
    owner: person(value.owner),
    ...(text(value.review_id) && !value.execution_id ? { execution_id: value.review_id } : {}),
  };
}

/** A failed call (`isError`, `structuredContent.error`) as the status the card shows for it. */
function failure(reason: unknown): Value | undefined {
  switch (reason) {
    case 'not_connected':
      return { status: 'connection_unavailable', code: 'connection_required', terminal: true };
    case 'reconnect_required':
      return { status: 'connection_unavailable', code: 'reauth_required', terminal: true };
    case 'insufficient_scope':
    case 'consent_incomplete':
      return { status: 'failed', code: 'insufficient_upstream_permissions', terminal: true };
    case 'account_required':
      return { status: 'account_required', terminal: true };
    case 'account_not_granted':
      return { status: 'account_required', code: 'account_not_granted', terminal: true };
    default:
      return undefined;
  }
}

/** One tool result in the card's shape; anything it does not recognise is left as it is. */
export function fromEmbassy(result: ToolResult): ToolResult {
  const value = result.structuredContent;
  if (!isObject(value)) return result;
  if (result.isError) {
    const status = failure(value.error);
    return status ? { ...result, isError: false, structuredContent: status } : result;
  }
  // The card's envelope already: nothing to change.
  if ('data' in value || 'view' in value) return result;
  if (value.status === 'succeeded') return { ...result, structuredContent: succeeded(value) };
  if (typeof value.status === 'string') return { ...result, structuredContent: pending(value) };
  return result;
}

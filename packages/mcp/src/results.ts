/**
 * What a tool returns for each way a call can end, in the result envelope the
 * card and assistants read (docs/compatibility.md): pure functions of the
 * outcome, the caller and the server's links, so each shape is tested on its
 * own.
 */
import type { Capability } from '@embassys/connector-sdk';
import type { AccessError, AppLinks, AttachmentOutcome, CallOutcome, Person } from '@embassys/core';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { explain, UNEXPECTED } from './copy.ts';
import { FILES_EXTENSION, PRESENTATION_META, RECORDS_META } from './protocol-ids.ts';

/** What a result is written for: who called, where the app is and how the card names a read. */
export interface ResultContext {
  callerId: string;
  links: AppLinks;
  /** The server's public origin, for staged upload URLs. */
  publicUrl?: string | undefined;
  /** The `view.kind` a read names, as the card knows it; the capability ID if none. */
  viewKind?: ((capabilityId: string) => string | undefined) | undefined;
  /** How the card draws a capability it has no view for; left out, by its operation. */
  presentation?: Presenter | undefined;
}

/**
 * The card's presentation of a capability's result from the accounts of these
 * connectors (`PRESENTATION_META`), or undefined for one the card knows.
 */
export type Presenter = (
  capabilityId: string,
  connectors: string[],
) => Record<string, unknown> | undefined;

/** How long an assistant should leave a waiting request before checking once. */
export const CHECK_AFTER_SECONDS = 300;

/** A failed call: `isError`, the words, and the reason as `structuredContent.error`. */
export function failure(text: string, reason: string, retryAfter?: number): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: {
      error: reason,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
  };
}

/** A call that failed for a reason nobody can act on, logged for the operator. */
export function unexpected(tool: string, error: unknown): CallToolResult {
  console.error('tool failed', tool, error);
  return failure(UNEXPECTED, 'error');
}

/**
 * The refusals answered as a status rather than an error, so the card can say
 * what to do: no account, one to connect again, access the account did not
 * allow, and which account to act from.
 */
const AS_STATUS: Record<string, { status: string; code?: string }> = {
  not_connected: { status: 'connection_unavailable', code: 'connection_required' },
  reconnect_required: { status: 'connection_unavailable', code: 'reauth_required' },
  insufficient_scope: { status: 'failed', code: 'insufficient_upstream_permissions' },
  consent_incomplete: { status: 'failed', code: 'insufficient_upstream_permissions' },
  account_required: { status: 'account_required', code: 'account_required' },
  account_not_granted: { status: 'account_required', code: 'account_not_granted' },
};

/** Serializes `AccountChoice` for the wire envelope (adding `[field]` / `[field]_id` when present). */
function wireAccount(
  choice: NonNullable<AccessError['accounts']>[number],
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    account_id: choice.account_id,
    account: choice.account,
  };
  if (choice.destination_field && choice.destination_id !== undefined) {
    base[`${choice.destination_field}_id`] = choice.destination_id;
    base[choice.destination_field] = choice.destination ?? choice.destination_id;
    if (choice.primary) base.primary = true;
  }
  return base;
}

/** An access refusal as the assistant sees it, with `retry_after` when there is one. */
export function refused(error: AccessError, links: AppLinks): CallToolResult {
  const text = explain(error, links);
  const as = Object.hasOwn(AS_STATUS, error.reason) ? AS_STATUS[error.reason] : undefined;
  if (!as) return failure(text, error.reason, error.retryAfter);
  const output = {
    ...as,
    ...(error.accounts
      ? { accounts: error.accounts.map(wireAccount), stage: 'execution' }
      : { stage: 'complete' }),
    terminal: true,
    next_step: text,
  };
  return {
    content: [{ type: 'text', text }],
    structuredContent: output,
  };
}

/** What a disconnected assistant gets from every tool call: the way back, which only its owner can take. */
export function disconnectedResult(url: string, text: string): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      status: 'failed',
      code: 'assistant_disconnected',
      allow_url: url,
      message: text,
    },
    isError: true,
  };
}

/** A person as assistants see them: `handle` and `display_name`. */
export function personView(person: Person | null) {
  return person
    ? { handle: person.username ?? person.email, display_name: person.name || null }
    : null;
}

/** "a", "a and b", "a, b and c". */
function joinAnd(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function nameOf(person: Person): string {
  return person.name || person.username || person.email;
}

/** The fields of `value` named, when present. */
function pick(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => value[k] !== undefined).map((k) => [k, value[k]]));
}

/** The `stage` of a call that has not succeeded, by its status. */
const STAGES: Record<string, string> = {
  waiting: 'permission',
  declined: 'permission',
  withdrawn: 'permission',
  expired: 'permission',
  permission_inactive: 'permission',
  assistant_blocked: 'permission',
  running: 'execution',
  unknown: 'execution',
};

type Outcome<S extends CallOutcome['status']> = Extract<CallOutcome, { status: S }>;

/** A call that ran: what was read or written in `data`, how the card draws it in `view`. */
export function succeededResult(
  capability: Capability<unknown>,
  input: Record<string, unknown>,
  outcome: Outcome<'succeeded'>,
  context: ResultContext,
): CallToolResult {
  const viewKind = context.viewKind ?? (() => undefined);
  const { result, permission } = outcome;
  const produced = result.output as Record<string, unknown>;
  const write = capability.effect === 'write' ? capability.view : undefined;
  const kept = result.execution;
  let data: Record<string, unknown>;
  let view: Record<string, unknown>;
  if (write) {
    data = produced;
    view = { kind: write.kind(input) };
  } else if (!capability.list) {
    // A read of one thing, such as where someone is, is its own data, not a list.
    data = produced;
    view = { kind: viewKind(capability.id) ?? capability.id };
  } else {
    const list = capability.list;
    const records = produced[list.records];
    data = {
      records: Array.isArray(records) ? records : [],
      ...(list.cursor ? { next_cursor: produced[list.cursor.output] ?? null } : {}),
      ...pick(produced, ['untrusted_content', 'warning', 'skipped_accounts', 'note']),
    };
    view = {
      kind: viewKind(capability.id) ?? capability.id,
      // A read of a range names it as the view's `window`.
      ...(typeof produced.from === 'string' && typeof produced.to === 'string'
        ? { window: { start: produced.from, end: produced.to } }
        : {}),
      attachment_downloads: permission?.terms.attachment_downloads === true,
      ...(kept?.details
        ? { record_details: kept.details.map((state, index) => ({ index, state })) }
        : {}),
    };
  }
  const written = write?.written?.(input, produced);
  // Your own accounts you Blocked this assistant on, which it did not read (D187).
  const leftOut = outcome.leftOut ?? [];
  const output = {
    status: 'succeeded',
    data,
    view,
    stage: 'complete',
    terminal: true,
    owner: personView(outcome.owner),
    ...(permission
      ? {
          // A device's answer is read again by its ask's handle (D19).
          request_id: result.handle ?? permission.id,
          access_once: permission.once,
          access_until: permission.validUntil?.toISOString() ?? null,
        }
      : {}),
    ...(outcome.action ? { review_id: outcome.action.id } : {}),
    ...(kept ? { execution_id: kept.id, expires_at: kept.expiresAt.toISOString() } : {}),
    ...(leftOut.length
      ? { left_out: leftOut.map((a) => ({ account: a.label, reason: 'own_agent_blocked' })) }
      : {}),
    // The accounts whose search window this read kept to (D249).
    ...(result.windows?.length
      ? {
          search_windows: result.windows.map((w) => ({
            account: w.label,
            from: w.from,
            to: w.to,
          })),
        }
      : {}),
    ...(kept?.details?.includes('deferred')
      ? {
          next_step:
            capability.keep?.details?.step ??
            'Some records are shown in part; the first few were loaded in full. Use get_record_details ' +
              'with this execution_id and the zero-based record_index to open another. Do not treat a ' +
              'record shown in part as empty or summarize it from its preview.',
        }
      : {}),
  };
  const from = result.accounts.map((a) => `${a.label} (${a.connector})`).join(', ');
  const notRead = [
    ...result.skipped.map((s) =>
      s.reason === 'reconnect_required'
        ? `${s.label} (needs connecting again${outcome.owner.id === context.callerId ? ` at ${context.links.connections()}` : ''})`
        : `${s.label} (${s.reason})`,
    ),
    ...leftOut.map((a) => `${a.label} (the user blocked this assistant from it)`),
  ];
  const skipped = notRead.length ? ` Not read: ${notRead.join(', ')}.` : '';
  const yours = outcome.owner.id === context.callerId;
  const windows = result.windows?.length
    ? ` Searched only inside the time ${yours ? 'the user keeps' : `${nameOf(outcome.owner)} keeps`} ` +
      `${result.windows.length === 1 ? 'it' : 'each account'} to: ` +
      result.windows.map((w) => `${w.label} ${spanOf(w)}`).join(', ') +
      '. To search other dates, name them in the call; that asks first.'
    : '';

  const presented = context.presentation?.(
    capability.id,
    result.accounts.map((a) => a.connector),
  );
  const meta = {
    ...(written ? { [RECORDS_META]: [written] } : {}),
    ...(presented ? { [PRESENTATION_META]: presented } : {}),
  };
  return {
    content: [
      { type: 'text', text: `${outcome.action ? 'Done in' : 'From'} ${from}.${skipped}${windows}` },
      { type: 'text', text: JSON.stringify(output) },
    ],
    structuredContent: output,
    ...(Object.keys(meta).length ? { _meta: meta } : {}),
  };
}

/** A search window's days in words: "from 2026-05-20", "to 2026-12-31", "from … to …". */
function spanOf(window: { from: string | null; to: string | null }): string {
  if (window.from && window.to) return `from ${window.from} to ${window.to}`;
  return window.from ? `from ${window.from}` : `to ${window.to}`;
}

type Pending = Exclude<CallOutcome, { status: 'succeeded' | 'upload_required' }>;
type Fields = Record<string, unknown>;

/** Staged attachment uploads required before a write call can proceed (D271). */
export function uploadRequiredResult(
  capability: Capability<unknown>,
  outcome: Outcome<'upload_required'>,
  context: ResultContext,
): CallToolResult {
  const base = (context.publicUrl ?? '').replace(/\/$/, '');
  const uploads = outcome.uploads.map((u) => ({
    upload_id: u.uploadId,
    filename: u.filename,
    media_type: u.mediaType,
    size_bytes: u.expectedBytes,
    upload_url: `${base}/v1/attachment-upload/${u.uploadId}`,
    upload_token: u.token,
    expires_at: u.expiresAt.toISOString(),
  }));
  const message = 'Upload the requested attachment files before continuing.';
  const nextStep =
    'For each entry in uploads, either send an HTTP PUT with the raw file bytes to upload_url ' +
    '(header X-Upload-Token set to upload_token and Content-Type set to media_type), or call ' +
    'upload_attachment with upload_id, upload_token, and content_base64 (or content_text) if ' +
    'direct HTTP PUT is not available. Once all uploads succeed, ' +
    `call ${capability.toolName} again with the same inputs, replacing attachments with attachment_ids ` +
    'set to the list of upload_id values.';
  const output: Fields = {
    status: 'upload_required',
    stage: 'upload',
    terminal: false,
    owner: personView(outcome.owner),
    uploads,
    message,
    next_step: nextStep,
  };
  return {
    content: [
      { type: 'text', text: `${message} ${nextStep}` },
      { type: 'text', text: JSON.stringify(output) },
    ],
    structuredContent: output,
  };
}

/** Approved, and the device has not answered yet (D19). */
function deviceWaiting(tool: string, outcome: Pending, context: ResultContext): Fields {
  const device =
    outcome.owner.id === context.callerId ? 'your device' : `${nameOf(outcome.owner)}'s device`;
  return {
    stage: 'execution',
    check_after_seconds: CHECK_AFTER_SECONDS,
    terminal: false,
    message: `Waiting for ${device} to answer.`,
    next_step:
      `Allowed, and ${device} has not answered yet. Tell the user and end this turn. Call ${tool} again ` +
      'with this request_id to get the answer once it has come: never without it, which asks the device ' +
      'again. Never call it in a loop.',
  };
}

/** Why a search waits although it would run at once: it names dates outside the window (D249). */
const OUTSIDE =
  'It names dates outside the time the account is kept to, so it waits for approval. ';

/** Your own data, waiting on you: where you approve it (`approve_url`). */
function waitingOnYou(tool: string, outcome: Outcome<'waiting'>, links: AppLinks): Fields {
  // Your setting for the tool asks you before anything is read (D267).
  if (outcome.request.terms?.each_time === true)
    return {
      approve_url: links.request(outcome.request.id),
      request_expires_at: outcome.request.requestExpiresAt.toISOString(),
      terminal: false,
      message: 'Waiting for you to approve: your settings ask you before this agent reads it.',
      next_step:
        'This waits for the user: give them approve_url to approve it in Embassy and end this turn. ' +
        `Call ${tool} again with the same inputs to check: it runs as soon as it is approved.`,
    };
  return {
    approve_url: links.request(outcome.request.id),
    request_expires_at: outcome.request.requestExpiresAt.toISOString(),
    terminal: false,
    ...(outcome.outsideWindow ? { outside_search_window: true } : {}),
    message: outcome.outsideWindow
      ? 'Waiting for you to approve: it names dates outside the time you keep this account to.'
      : 'Waiting for you to approve.',
    // The message says why it waits outside a window; the step says only what to do (D249).
    next_step: outcome.outsideWindow
      ? 'This waits for the user: give them approve_url to approve it in Embassy and end this turn. ' +
        `Call ${tool} again with the same inputs to check: it runs as asked as soon as it is approved.`
      : 'This waits for the user: give them approve_url to approve it in Embassy (with no account connected ' +
        `for this yet, they connect one at ${links.connections()} first) and end this turn. Call ${tool} ` +
        'again with the same inputs to check: it runs as soon as it is approved.',
  };
}

/** Someone else's data, waiting on them. */
function waitingOnThem(tool: string, outcome: Outcome<'waiting'>): Fields {
  const who = nameOf(outcome.owner);
  // Someone with no account here yet, whom the server emailed (D129).
  if (outcome.owner.invited)
    return {
      owner_status: 'invited',
      request_expires_at: outcome.request.requestExpiresAt.toISOString(),
      check_after_seconds: CHECK_AFTER_SECONDS,
      terminal: false,
      message: `Waiting for ${who}, who doesn't have an account yet and was emailed the request.`,
      next_step:
        `${who} has no account on this server yet and was emailed this request, which they can answer from ` +
        'the email. Tell the user it is waiting for them, that they have no account yet and were emailed, and end ' +
        `this turn. Only if you can schedule a follow-up the user wants, check once in about ` +
        `${CHECK_AFTER_SECONDS / 60} minutes; otherwise continue when the user asks. Call ${tool} again with the same ` +
        'inputs, or with this request_id, to check: it runs once approved and never asks twice. Never call it in a loop.',
    };
  return {
    request_expires_at: outcome.request.requestExpiresAt.toISOString(),
    check_after_seconds: CHECK_AFTER_SECONDS,
    terminal: false,
    ...(outcome.outsideWindow ? { outside_search_window: true } : {}),
    message: `Waiting for ${who} to approve.`,
    next_step:
      (outcome.outsideWindow ? OUTSIDE : '') +
      `${outcome.created ? 'Asked' : 'Still waiting for'} ${who}; they decide in Embassy. Tell the user it is waiting ` +
      `for their answer and end this turn. Only if you can schedule a follow-up the user wants, check once in about ` +
      `${CHECK_AFTER_SECONDS / 60} minutes; otherwise continue when the user asks. Call ${tool} again with the same ` +
      'inputs, or with this request_id, to check: it runs once approved and never asks twice. Never call it in a loop.',
  };
}

function resultExpired(tool: string): Fields {
  return {
    status: 'expired',
    code: 'result_expired',
    stage: 'result',
    terminal: true,
    message: 'This result is no longer available.',
    next_step:
      'This result is no longer available: Embassy keeps it only briefly. Nothing new was read. ' +
      `Call ${tool} without request_id only if the user asks for it again.`,
  };
}

function permissionInactive(tool: string): Fields {
  return {
    terminal: true,
    message: 'This permission no longer covers the request.',
    next_step:
      `The permission from this request no longer covers this call: it ended, was used once, or the inputs differ. ` +
      `Call ${tool} without request_id only if the user wants to ask again.`,
  };
}

/** A write or read held for someone to confirm, or a write running now. */
function held(
  tool: string,
  outcome: Outcome<'pending_review' | 'running'>,
  links: AppLinks,
): Fields {
  const who = nameOf(outcome.owner);
  const review = outcome.status === 'pending_review';
  const action = 'action' in outcome ? outcome.action : null;
  const id = action?.id ?? (outcome as { execution: { id: string } }).execution.id;
  // Ask me: the user confirms what their own assistant does first.
  const yours = action
    ? action.holderCheck
    : (outcome as { checkedBy: 'holder' | 'owner' }).checkedBy === 'holder';
  const checker = yours ? 'you' : who;
  const follow = action
    ? 'with the same inputs and this request_id to finish the approved write or see its outcome. It never runs twice.'
    : 'with the same inputs, or with this request_id, to see the outcome.';
  return {
    review_id: id,
    ...(review
      ? {
          review_expires_at: (
            action?.reviewExpiresAt ??
            (outcome as { execution: { expiresAt: Date } }).execution.expiresAt
          ).toISOString(),
          check_after_seconds: CHECK_AFTER_SECONDS,
        }
      : {}),
    ...(review && yours ? { checked_by: 'you', review_url: links.review(id) } : {}),
    terminal: false,
    message: review ? `Waiting for ${checker} to confirm this.` : 'Running now.',
    next_step: !review
      ? `Still running. Call ${tool} again with the same inputs to see the outcome; it never runs twice.`
      : yours
        ? 'The user asked to confirm what this assistant does here before it happens. Tell them to confirm it ' +
          `at review_url and end this turn. Call ${tool} again ${follow} Never call it in a loop.`
        : `${who} ${action ? 'confirms each one before it is sent or added' : 'checks each result before it is shared'}. ` +
          `Tell the user it is waiting for ${who} and end this turn. Call ${tool} again ${follow} Never call it in a loop.`,
  };
}

/** Not confirmed by the one who checks, or a write that failed when it ran. */
function notConfirmed(tool: string, outcome: Outcome<'rejected' | 'failed'>): Fields {
  const who = nameOf(outcome.owner);
  const rejected = outcome.status === 'rejected';
  const action = 'action' in outcome ? outcome.action : null;
  const refuser = (
    action ? action.holderCheck : (outcome as { checkedBy?: string }).checkedBy === 'holder'
  )
    ? 'You'
    : who;
  return {
    review_id: action?.id ?? (outcome as { execution: { id: string } }).execution.id,
    ...(rejected || !action ? {} : { code: action.error }),
    terminal: true,
    message:
      !action || rejected ? `${refuser} did not confirm this.` : `This failed (${action.error}).`,
    next_step: !action
      ? `${refuser === 'You' ? 'The user' : who} did not confirm this; nothing was shared. ` +
        `Only call ${tool} again if the user asks.`
      : rejected
        ? `${refuser} did not confirm this. Nothing was sent or added. Only call ${tool} again if the user asks.`
        : 'This failed; code says why. Do not retry unchanged unless the user asks.',
  };
}

/** A write whose outcome at the provider is not known (D244): never sent again on its own. */
function unknownOutcome(tool: string, outcome: Outcome<'unknown'>): Fields {
  return {
    review_id: outcome.action.id,
    code: outcome.action.error,
    terminal: true,
    message: 'This was sent, but whether it went through is not known.',
    next_step:
      'It was sent to the provider and no clear answer came back, so it may or may not have happened. ' +
      `It will not be sent again, and calling ${tool} again with the same inputs only shows this. ` +
      'Check first (read the calendar, the sent mail or the tasks) and tell the user what you find; ' +
      'only send something anew if it did not happen and the user asks.',
  };
}

function blocked(tool: string, outcome: Outcome<'assistant_blocked'>, links: AppLinks): Fields {
  // On the user's own data, by their setting for this tool on each account (D263).
  if (outcome.own) {
    const accounts = outcome.own.blocked.map((a) => a.label);
    const which = accounts.length ? joinAnd(accounts) : 'these accounts';
    const named = outcome.own.tool ? `“${outcome.own.tool}”` : 'this';
    return {
      code: 'own_agent_blocked',
      terminal: true,
      left_out: outcome.own.blocked.map((a) => ({ account: a.label, reason: 'own_agent_blocked' })),
      permission_url: links.sharedPermission(outcome.request.id),
      settings_url: links.agents(),
      message: `You've blocked this assistant from ${named} on ${which}.`,
      next_step:
        `The user set ${named} to Blocked for this assistant on ${which}, so nothing was read or sent. ` +
        `Tell the user; they can change it on this assistant's page at settings_url. Only call ${tool} again if the user asks.`,
    };
  }
  return {
    terminal: true,
    permission_url: links.sharedPermission(outcome.request.id),
    message: "You've blocked this assistant from using this permission.",
    next_step:
      `The user blocked this assistant on this permission, so ${nameOf(outcome.owner)} was not asked. Tell the user; they ` +
      `can allow it at permission_url. Only call ${tool} again if the user asks.`,
  };
}

/** Declined, withdrawn or not answered in time. */
function ended(tool: string, outcome: Outcome<'declined' | 'withdrawn' | 'expired'>): Fields {
  // Only the one who asked can withdraw a request: that is the user, not the owner.
  const who = outcome.status === 'withdrawn' ? 'You' : nameOf(outcome.owner);
  const words = {
    declined: 'declined this request',
    withdrawn: 'withdrew this request',
    expired: 'did not answer in time',
  }[outcome.status];
  return {
    ...(outcome.action ? { review_id: outcome.action.id } : {}),
    terminal: true,
    message: `${who} ${words}.`,
    next_step: `${who} ${words}. Nothing was shared or sent. Only call ${tool} again if the user asks you to ask again.`,
  };
}

function statusFields(tool: string, outcome: Pending, context: ResultContext): Fields {
  switch (outcome.status) {
    case 'waiting':
      return outcome.owner.id === context.callerId
        ? waitingOnYou(tool, outcome, context.links)
        : waitingOnThem(tool, outcome);
    case 'result_expired':
      return resultExpired(tool);
    case 'permission_inactive':
      return permissionInactive(tool);
    case 'pending_review':
    case 'running':
      return held(tool, outcome, context.links);
    case 'rejected':
    case 'failed':
      return notConfirmed(tool, outcome);
    case 'unknown':
      return unknownOutcome(tool, outcome);
    case 'assistant_blocked':
      return blocked(tool, outcome, context.links);
    default:
      return ended(tool, outcome);
  }
}

/** A call that has not succeeded: where it stands and what the assistant does next. */
export function pendingResult(
  capability: Capability<unknown>,
  outcome: Pending,
  context: ResultContext,
): CallToolResult {
  const tool = capability.toolName;
  const handle = outcome.status === 'waiting' ? outcome.handle : undefined;
  const base = {
    status: outcome.status,
    request_id: handle ?? outcome.request.id,
    owner: personView(outcome.owner),
  };
  const fields = handle
    ? deviceWaiting(tool, outcome, context)
    : statusFields(tool, outcome, context);
  const output: Fields = { ...base, ...fields };
  // Where it stands: deciding on the permission, checking the result or the write, running.
  output.stage ??=
    outcome.status === 'pending_review'
      ? capability.effect === 'write'
        ? 'action_review'
        : 'result_review'
      : (STAGES[outcome.status] ?? 'complete');
  return {
    content: [
      { type: 'text', text: `${output.message as string} ${output.next_step as string}` },
      // The fields themselves too, as a succeeded call's are: a client that
      // keeps structuredContent for its card gives the model only the text,
      // which names approve_url and request_id without them otherwise.
      { type: 'text', text: JSON.stringify(output) },
    ],
    structuredContent: output,
  };
}

/** What a tool returns for each way a call can end. */
export function outcomeResult(
  capability: Capability<unknown>,
  input: Record<string, unknown>,
  outcome: CallOutcome,
  context: ResultContext,
): CallToolResult {
  if (outcome.status === 'succeeded') return succeededResult(capability, input, outcome, context);
  if (outcome.status === 'upload_required')
    return uploadRequiredResult(capability, outcome, context);
  return pendingResult(capability, outcome, context);
}

/**
 * The `continuation` on a call that is still open: the same tool with the
 * same inputs and the request's id, which follows the request and never asks
 * twice. The card calls it to see the outcome.
 */
export function withContinuation(
  result: CallToolResult,
  tool: string,
  args: Record<string, unknown>,
): CallToolResult {
  const output = result.structuredContent as Record<string, unknown> | undefined;
  if (!output || output.terminal !== false || output.status === 'upload_required') return result;
  const requestId = typeof output.request_id === 'string' ? output.request_id : undefined;
  const call = { ...args, ...(requestId ? { request_id: requestId } : {}) };
  return { ...result, structuredContent: { ...output, continuation: { tool, arguments: call } } };
}

/** An attachment ready to download: the 60-second link, HTTP endpoint, MCP tool token, and `/files` target (D282). */
export function attachmentResult(
  outcome: Extract<AttachmentOutcome, { status: 'succeeded' }>,
  publicUrl: string,
): CallToolResult {
  const base = publicUrl.replace(/\/$/, '');
  const path = `/v1/attachment-download/${outcome.executionId}`;
  const url = `${base}/v1/attachment-download#${outcome.executionId}/${outcome.token}`;
  const endpoint = `${base}${path}`;
  const expiresAt = outcome.expiresAt.toISOString();
  const output = {
    status: 'succeeded',
    execution_id: outcome.executionId,
    data: {
      records: [
        {
          attachments: [
            {
              filename: outcome.file.filename,
              media_type: outcome.file.mediaType,
              size_bytes: outcome.file.sizeBytes,
              sha256: outcome.file.sha256,
            },
          ],
        },
      ],
      next_cursor: null,
    },
    download_url: url,
    download_endpoint: endpoint,
    download_token: outcome.token,
    sha256: outcome.file.sha256,
    expires_at: expiresAt,
    view: { kind: outcome.capability, download_url: url },
    next_step:
      'Download this approved attachment within 60 seconds: open download_url in a browser, ' +
      'send an HTTP GET to download_endpoint with header X-Download-Token set to download_token ' +
      '(up to 10 MiB), or call download_attachment with execution_id and download_token if direct ' +
      'HTTP GET is not available (up to 2 MiB). Call get_attachment_download again for a fresh link.',
  };
  return {
    content: [
      { type: 'text', text: `${outcome.file.filename} is ready to download.` },
      { type: 'text', text: JSON.stringify(output) },
    ],
    structuredContent: output,
    _meta: {
      [FILES_EXTENSION]: {
        downloads: [
          {
            path,
            credentials: 'include',
            headers: { 'X-Download-Token': outcome.token },
            filename: outcome.file.filename,
            mimeType: outcome.file.mediaType,
            sizeBytes: outcome.file.sizeBytes,
            sha256: outcome.file.sha256,
            expiresAt,
          },
        ],
      },
    },
  };
}

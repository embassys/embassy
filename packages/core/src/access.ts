/**
 * Runs capabilities on an owner's connected accounts and records every run.
 *
 * An owner can connect several accounts of one provider (two Google accounts,
 * say). A call can name one with `account`. Without one:
 * - a read runs on every account, and the records are merged, ordered and
 *   tagged with their account; an account that fails is skipped and reported
 *   instead of failing the call;
 * - a write, or a read whose capability cannot merge (no `list`), runs only
 *   when the owner has exactly one account, and otherwise is refused with
 *   `account_required` so the assistant asks which one.
 *
 * A read's next page cursor is sealed with the server's key and bound to the
 * permission, the person and assistant, the inputs and the accounts
 * (`./cursor.ts`); one presented otherwise is refused.
 *
 * A read whose capability says how (`keep`) is kept for 10 minutes
 * (D29): its records' IDs and a digest, never their content.
 * `recall` reads the same records again by ID and `open` reads one in full,
 * each refused when the provider now returns something else, and each, with
 * `onRecord`, only under the grant the read ran under: its terms and the
 * person asking come from the grant, never looked up again.
 *
 * `Access` runs on the owner's accounts without deciding who may: callers
 * decide first, and hand it what they decided as an `Authorized` grant
 * (`./grant.ts`), which only `Permissions`, `ShareLinks` and `ownerGrant`
 * make. The grant names the owner, the person asking, the accounts and the
 * owner's choices; nothing a call passes can widen them.
 */
import {
  authTraits,
  bindingOf,
  ConnectorError,
  ConnectorRegistry,
  apiKeyOf,
  connectorHttp,
  deviceOf,
  type Capability,
  type DeviceAsker,
  type Fetch,
  type RecordList,
  type RecordParts,
  type ResolvedUpload,
  type RunContext,
  outsideWindow as outsideOf,
  type WindowDays,
  windowDays,
} from '@embassys/connector-sdk';
import type {
  AccessAction,
  AccessLogStore,
  AuditStore,
  AutoDecision,
  Connection,
  Execution,
  ExecutionStore,
  HeldUse,
  Kept,
  KeptPart,
  PermissionTerms,
  Id,
} from '@embassys/storage';
import type { AgentUnlock } from './account-locks.ts';
import { canonical, digest } from './canonical.ts';
import { connectorFetchFor, type ConnectorFetch, type Connections } from './connections.ts';
import type { Devices } from './devices.ts';
import {
  bindingChanged,
  cursorFingerprint,
  Cursors,
  grantOf,
  type CursorBinding,
} from './cursor.ts';
import {
  grantAccounts,
  holderOf,
  isAuthorized,
  ownerOf,
  permissionIdOf,
  termsOf,
  type Authorized,
} from './grant.ts';
import type { Vault } from './vault.ts';
import { labelRecords } from './untrusted.ts';
import { AccessError } from './errors.ts';
import { AccessEvents, type AccessEvent, type CallFacts } from './events.ts';
import { throttled, type ShouldThrottle } from './throttle.ts';

/**
 * One call to run under a grant (`Access.run`): what the caller says about
 * the call itself. Whose accounts, which of them, for whom and with which of
 * the owner's choices come from the grant.
 */
export interface RunCall {
  /** Who asked: the OAuth client ID for MCP, `app` for the owner's apps. */
  actor: string;
  capability: string;
  input: unknown;
  /** Picks one of the grant's accounts, by its connection ID or its label (email address). */
  account?: string | undefined;
  signal?: AbortSignal | undefined;
  /** The trace ID of the request that asked, for the access log; a new one when left out. */
  traceId?: string | undefined;
  /** Keeps a read whose capability can be kept, for the assistant that asked. */
  keep?: KeepRequest | undefined;
  /** For a device connector: follows the ask this handle names instead of asking anew (D19). */
  device?: { handle: string } | undefined;
  /**
   * The owner checks each result before it is released (the client API's
   * `before_release` guardrail): a device calendar shows the owner the events on the
   * phone, which answers only once they approve (D54); any other account's
   * read is kept and held for them, after the holder when they check too.
   */
  ownerChecks?: boolean | undefined;
  /** The calling agent's key, which opens the owner's locked accounts it has a copy for (D200). */
  unlock?: AgentUnlock | undefined;
  /**
   * For a held write: its operation ID (the write's ID), which the
   * connector passes to the provider as its idempotency key (D244).
   */
  operationId?: string | undefined;
  /**
   * The owner approved the time this read names itself, outside the search
   * window on their accounts (D249): it runs as asked, without the window.
   * Left out, each account's read keeps to its window.
   */
  outsideApproved?: boolean | undefined;
  /**
   * What Auto decided for this call (D264): kept with a read it keeps, and
   * an approved one logged as the server's own approval.
   */
  auto?: AutoDecision | undefined;
  /** Staged attachment uploads resolved for a write whose capability declares `uploads` (D270). */
  uploads?: readonly ResolvedUpload[] | undefined;
}

/**
 * Who reads a record of a kept read again (`Access.onRecord`, `open`): the
 * grant it is read under names the owner, the person asking and the terms.
 */
export type RecordCall = Pick<RunCall, 'actor' | 'traceId' | 'signal' | 'unlock' | 'auto'>;

/** A call with what its grant says, as a run reads it; made only by `resolve`. */
interface RunRequest extends RunCall {
  ownerId: Id<'user'>;
  /** The person whose assistant asked; the owner when left out. */
  requesterId?: Id<'user'> | undefined;
  /** The permission this runs under: the access log names it and the limiter is asked. */
  permissionId?: Id<'permission'> | undefined;
  /**
   * The share link this reads through, instead of a permission: the access
   * log names it and no requester, and its page cursors are bound to it.
   */
  shareLinkId?: Id<'shareLink'> | undefined;
  /** The owner's choices to run with (parts shared, bindings); none for the owner's own. */
  terms?: PermissionTerms | undefined;
  /** Only these of the owner's accounts; every one when left out. */
  connectionIds?: readonly string[] | undefined;
  /** The days each account's read keeps to (D249), set as it runs; none for an account without a window. */
  windows?: ReadonlyMap<string, WindowDays> | undefined;
}

/** What a run reads from its grant; refuses anything not minted as one. */
function resolve(grant: Authorized, call: RunCall): RunRequest {
  if (!isAuthorized(grant)) throw new Error('Access runs only under an authorized grant');
  const accounts = grantAccounts(grant);
  return {
    ...call,
    ownerId: ownerOf(grant),
    requesterId: holderOf(grant) ?? undefined,
    permissionId: permissionIdOf(grant) ?? undefined,
    shareLinkId: grant.kind === 'share_link' ? grant.link.id : undefined,
    terms: termsOf(grant),
    connectionIds: accounts ?? undefined,
  };
}

/**
 * What reading a kept read again reads from its grant (D105): the read must
 * have run under it, the owner's own grant for a read of their own accounts
 * or the permission's for one under it, so the terms, the person asking and
 * the access log's permission are the grant's and never looked up again.
 */
function resolveKept(grant: Authorized, execution: Execution, call: RunCall): RunRequest {
  const request = resolve(grant, call);
  if (
    grant.kind === 'share_link' ||
    request.ownerId !== execution.ownerId ||
    (request.permissionId ?? null) !== execution.permissionId
  )
    throw new Error('a kept read is read again only under the grant it ran under');
  return request;
}

/** Who a kept read is for, and how to find it again. */
export interface KeepRequest {
  /** The OAuth client ID of the assistant; only it can follow or open the read. */
  clientId: string;
  /** From the call's inputs and account; following the request matches it. */
  fingerprint: string;
  /** When the permission ends, if before the 10 minutes do. */
  until?: Date | null | undefined;
  /** Holds the read for the holder to confirm before their assistant gets it (Ask me). */
  review?: boolean | undefined;
  /** Why the assistant says it reads this, shown to whoever checks it or what is held from it. */
  purpose?: string | undefined;
}

/** What asking a device gave a run besides its output. */
interface Issued {
  /** The handle that reads the answer again. */
  handle?: string;
  /** The owner approved the answer on the device. */
  checked?: boolean;
}

/**
 * A run on the owner's device that has not answered yet (D19): not a use and
 * not a failure. The call returns waiting, and `handle` follows it as its
 * `request_id`.
 */
export interface RunWaiting {
  status: 'waiting';
  handle: string;
}

/** Whether a run came to waiting on a device rather than a result. */
export function isWaiting(ran: RunResult | RunWaiting): ran is RunWaiting {
  return 'status' in ran && ran.status === 'waiting';
}

/**
 * Unwinds a connector's run when the device it asks has not answered yet;
 * `attempt` turns it into `RunWaiting`. Never leaves this module.
 */
class NotAnswered extends Error {
  readonly handle: string;

  constructor(handle: string) {
    super('the device has not answered yet');
    this.handle = handle;
  }
}

/** How long a read is kept. */
export const KEEP_MS = 10 * 60 * 1000;

/** A kept read as its result names it. */
export interface KeptRef {
  id: Id<'execution'>;
  expiresAt: Date;
  /** Per released record, for a capability whose records open in full: whether it was returned in full. */
  details: ('loaded' | 'deferred')[] | null;
}

/** A connected account as calls and results name it. */
export interface AccountRef {
  id: Id<'connection'>;
  connector: string;
  label: string;
}

export interface RunResult {
  /** The accounts that answered. */
  accounts: AccountRef[];
  /** Accounts left out of a merged read, and why. */
  skipped: (AccountRef & { reason: string })[];
  /**
   * The capability's output. For a merged read, its records come from every
   * account in `accounts`, each with `account` (the label) and `account_id`.
   */
  output: unknown;
  /** The kept read this result is, or the record opened from one. */
  execution?: KeptRef;
  /** For a device's answer: the handle that reads it again, the call's `request_id` (D19). */
  handle?: string;
  /** The owner saw this answer on their device and approved it there. */
  checked?: boolean;
  /** The accounts whose read kept to their owner's search window (D249), with its days. */
  windows?: AccountWindow[];
}

/** An account a read kept to its search window, and the days it kept (D249). */
export interface AccountWindow extends AccountRef {
  from: string | null;
  to: string | null;
}

/** What the owner's preview of a request asks for. */
export interface PreviewRequest {
  ownerId: Id<'user'>;
  capability: string;
  /** The request's own inputs. */
  input: unknown;
  /** The account the owner would approve with. */
  connectionId: Id<'connection'>;
  /** The owner's choices, such as which calendars; left out, each option's default. */
  bindings?: Record<string, unknown> | null | undefined;
  signal?: AbortSignal | undefined;
  /** The request names its own time outside the window, which approving it allows (D249). */
  outsideApproved?: boolean | undefined;
}

/** The client API's `PreviewOut`, but for the request's own rows. */
export interface PreviewResult {
  outcome: 'results' | 'none' | 'unavailable' | 'action';
  /** How many records there are, when the search ran out; otherwise null. */
  count: number | null;
  sample: Record<string, unknown>[];
  note: string;
}

/** A preview is a few records, from a few small pages at most. */
const PREVIEW_RECORDS = 3;
const PREVIEW_PAGES = 5;
/** A change's preview shows everything it names, up to this many records (D261). */
const PREVIEW_TARGETS = 25;
const PREVIEW_NOTES = {
  action: 'Review the exact inputs above. Actions are never run to preview them.',
  targets: 'What this change would touch in your account, as it is now, shown only to you.',
  targetsNone: 'None of what this change names is in this account.',
  results: 'Your own results for this request, shown only to you.',
  none: 'Nothing matches this request right now.',
  noneRecent: 'Nothing matches among your most recent items.',
  unavailable: 'Your results could not be loaded right now.',
} as const;

export interface AccessOptions {
  /**
   * Where runs and the changes they make are recorded (`./events.ts`); left
   * out, the storage sink over `log` and `audit` alone.
   */
  events?: AccessEvents;
  /** The access log, when `events` is left out. */
  log?: AccessLogStore;
  registry: ConnectorRegistry;
  connections: Connections;
  /** Where reads are kept; left out, nothing is. */
  executions?: ExecutionStore;
  fetch: Fetch;
  /** The deployment's middleware around connectors' calls to their providers (D68). */
  connectorFetch?: ConnectorFetch | undefined;
  now?: () => Date;
  /** The contract a call runs, as the access log names it, such as `calendar.read@1`. */
  templateOf?: (capability: string, input: unknown) => string | null;
  /**
   * The parts a read returns, by the client API's `returned_fields` names, under its
   * permission's terms (the parts the owner kept), for the access log. Left
   * out, reads record none.
   */
  fieldsOf?: (capability: string, input: unknown, terms: PermissionTerms | undefined) => string[];
  /**
   * The name the refusal carries, such as `google_gmail`, when the admin
   * turned this kind of data off on the server; null while it is on. Asked
   * before every provider call, so turning it off applies from the next one.
   */
  off?: (connector: string, kind: string) => string | null;
  /** Seals page cursors (`./cursor.ts`); left out, a key made for this process. */
  vault?: Vault;
  /** The audit trail, when `events` is left out; left out too, no events are written. */
  audit?: AuditStore;
  /** Asks the owner's devices, for device connectors; left out, they cannot run. */
  devices?: Devices;
  /** A limiter asked before each run under a permission (`grant`); left out, nothing is limited. */
  shouldThrottle?: ShouldThrottle;
}

/** A list read's paging: what its next cursor is bound to, and where a given cursor continues. */
interface Paging {
  binding: CursorBinding;
  /** When the read's first page ran, in seconds. */
  started: number;
  /** Each account's page token from the cursor given, by connection ID; null on a first page. */
  positions: Record<string, string> | null;
}

/** What the requester and the owner are told about a service the admin turned off. */
export const SERVICE_OFF_MESSAGE =
  "This server's admin has turned this service off. Nothing was read or sent.";

/**
 * How many records a run returned, as the access log counts them: its list's
 * records, else the one thing a read without a list returns (where someone
 * is) or a write did. Counted by the first array in the output, a location
 * reading, which has none, was logged as a read that found nothing.
 */
function count(list: RecordList | undefined, output: unknown): number | null {
  if (list) return recordsOf(list, output).length;
  return typeof output === 'object' && output !== null ? 1 : null;
}

/** The size of an output as JSON, in bytes. */
function size(output: unknown): number {
  return new TextEncoder().encode(JSON.stringify(output) ?? '').length;
}

/** The records of an output, by its list's field. */
function recordsOf(list: RecordList, output: unknown): Record<string, unknown>[] {
  const value = (output as Record<string, unknown>)[list.records];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function without(record: Record<string, unknown>, fields: string[]): Record<string, unknown> {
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
function shown(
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

const digestOf = (value: unknown) => digest(canonical(value));

/** Whether a read is held for someone to check, as `keep` holds it: by the holder, the owner or both. */
function holds(request: RunRequest): boolean {
  return !!request.keep && (request.keep.review === true || request.ownerChecks === true);
}

/** The accounts of a read that kept to their search window, for its result (D249). */
function kept(request: RunRequest, rows: Connection[]): { windows?: AccountWindow[] } {
  const windows = rows.flatMap((row) => {
    const days = request.windows?.get(row.id);
    return days ? [{ ...ref(row), from: days.from, to: days.to }] : [];
  });
  return windows.length ? { windows } : {};
}

function ref(row: Connection): AccountRef {
  return { id: row.id, connector: row.connector, label: row.label };
}

/**
 * The owner's choices for one account: those approved for it
 * (`terms.account_bindings`), else those for every account (`terms.bindings`),
 * else, on the owner's own calls, each option's default.
 */
function bindingsFor(
  capability: Capability<unknown>,
  connectionId: Id<'connection'>,
  terms: PermissionTerms | undefined,
): Record<string, unknown> {
  const options = capability.bindings ?? [];
  if (options.length === 0) return {};
  const chosen = terms?.account_bindings?.[connectionId] ?? terms?.bindings ?? {};
  return Object.fromEntries(options.map((o) => [o.name, chosen[o.name] ?? o.default]));
}

function asFailure(error: unknown): AccessError | null {
  if (error instanceof AccessError) return error;
  if (error instanceof ConnectorError)
    return new AccessError(error.reason, error.detail, { retryAfter: error.retryAfter });
  return null;
}

function changed(): AccessError {
  return new AccessError('review_content_changed', 'the results changed since they were read');
}

function names(rows: Connection[]): string {
  return rows.map((row) => row.label).join(', ');
}

/** The accounts to name one of, the `accounts` an `account_required` refusal carries. */
function choices(rows: Connection[]): { accounts: { account_id: string; account: string }[] } {
  return { accounts: rows.map((row) => ({ account_id: row.id, account: row.label })) };
}

/** Why an account was left out, in the reason codes the client API uses. */
function skipReason(reason: string): string {
  return reason === 'reconnect_required' ? 'connection_inactive:needs_reauth' : reason;
}

/** The sentence naming the accounts a read left out, for the result's `note`. */
function skippedNote(skipped: { account: string; account_id: string; reason: string }[]): string {
  const names = skipped.map((s) => s.account || s.account_id).join(', ');
  return (
    `Results from ${names} are not included (${skipped.map((s) => s.reason).join(', ')}). ` +
    "The other accounts' results are complete for this page. Try again later to include the " +
    'missing account; do not ask the owner for a new permission because of this.'
  );
}

/** Each account's next page token in a list read's outputs, by connection ID. */
function positionsOf(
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
function compare(a: unknown, b: unknown): number {
  const x = typeof a === 'string' ? Date.parse(a) : Number.NaN;
  const y = typeof b === 'string' ? Date.parse(b) : Number.NaN;
  if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  const text = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return text(a).localeCompare(text(b));
}

export class Access {
  private readonly options: AccessOptions;
  private readonly cursors: Cursors;
  /** Where every run and change is recorded: the access log, the audit trail and further sinks. */
  readonly events: AccessEvents;

  constructor(options: AccessOptions) {
    this.options = options;
    this.cursors = new Cursors(options.vault, () => this.now());
    this.events =
      options.events ??
      new AccessEvents({
        accessLog: options.log,
        audit: options.audit,
        templateOf: options.templateOf,
      });
  }

  capability(id: string): Capability<unknown> {
    const capability = this.options.registry.capabilities().get(id);
    if (!capability) throw new AccessError('unknown_capability', id);
    return capability;
  }

  /**
   * The capability as the account's own connector has it. The registry keeps
   * one per ID for its contract (its kind, input and list), which every
   * connector serving it shares, but each connector runs, keeps and opens its
   * records its own way: Google Calendar's and Outlook Calendar's
   * `calendar.read` differ. Anything that reads from an account uses this.
   */
  private capabilityOn(row: Connection, id: string): Capability<unknown> {
    return (
      this.options.registry.get(row.connector)?.definition.capabilities.find((c) => c.id === id) ??
      this.capability(id)
    );
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  /** The record fields a read under this permission leaves out (`leftOut`). */
  /** The fields of the parts the grant's terms leave out (none for the owner's own). */
  private omitted(capability: string, terms: PermissionTerms | undefined): string[] {
    return leftOut(this.parts(capability), terms);
  }

  /** The parts of a capability's records an owner can leave out, from its kind. */
  parts(capability: string): RecordParts {
    return this.options.registry.parts(this.capability(capability).kind);
  }

  /**
   * The parts a successful read returns, as the access log names them (`fields_returned`):
   * those its permission shares when it runs. Never throws.
   */
  private async fieldsReturned(request: RunRequest): Promise<string[]> {
    const { fieldsOf } = this.options;
    if (!fieldsOf) return [];
    try {
      return fieldsOf(request.capability, request.input, request.terms);
    } catch {
      return [];
    }
  }

  /**
   * Records one run on one account (or none) in the owner's access log; never
   * throws. A use is a `query` (a read) or `execute` (a write) unless
   * `as` says otherwise, and a successful read records the parts it returned;
   * `returned` gives the parts and the size instead, as for a download.
   * With `held`, a successful run's row is put there instead of written: a
   * read held for someone to check is a use once it is approved (D255).
   */
  private logger(request: RunRequest, as?: { action: AccessAction }, held?: HeldUse[]) {
    const started = Date.now();
    const template = this.events.templateOf(request.capability, request.input);
    const traceId = request.traceId ?? crypto.randomUUID().replace(/-/g, '');
    const read = this.options.registry.capabilities().get(request.capability)?.effect !== 'write';
    const action: AccessAction = as?.action ?? (read ? 'query' : 'execute');
    let shared: Promise<string[]> | undefined;
    return async (
      outcome: string,
      connectionId: Id<'connection'> | null,
      records: number | null,
      output?: unknown,
      returned?: { fields: string[]; bytes: number },
    ) => {
      const latencyMs = Date.now() - started;
      const ok = outcome === 'ok';
      const fields =
        ok && returned
          ? returned.fields
          : ok && action === 'query'
            ? await (shared ??= this.fieldsReturned(request))
            : [];
      const call: CallFacts = {
        ownerId: request.ownerId,
        actor: request.actor,
        // A link's reader is whoever holds its token, so the owner's log names nobody.
        requesterId: request.shareLinkId ? null : (request.requesterId ?? request.ownerId),
        permissionId: request.permissionId ?? null,
        shareLinkId: request.shareLinkId ?? null,
        capability: request.capability,
        connectionId,
        records,
        template,
        bytes: ok && returned ? returned.bytes : output === undefined ? 0 : size(output),
        latencyMs,
        traceId,
        action,
        fields,
        // The judge's scores too, where it was asked (D268).
        auto: request.auto?.approved
          ? {
              tool: request.auto.tool,
              note: request.auto.note,
              ...(request.auto.scores ? { scores: request.auto.scores } : {}),
            }
          : null,
      };
      if (ok && held) {
        held.push(call);
        return;
      }
      const event: AccessEvent = ok
        ? { type: 'call.ran', call }
        : outcome === 'rate_limited'
          ? { type: 'call.rate_limited', call }
          : { type: 'call.refused', reason: outcome, call };
      // A row that cannot be written is logged; refused only where the deployment fails closed.
      await this.events.emit(event);
    };
  }

  /** Writes the uses held back for a read that does not wait for a check after all. */
  private async writeHeld(held: HeldUse[] | undefined): Promise<void> {
    for (const call of held?.splice(0) ?? []) await this.events.emit({ type: 'call.ran', call });
  }

  /**
   * Writes the uses a read held for someone to check kept back (D255), once
   * it is approved: from then on the holder's assistant gets it. Called once,
   * by the decision that approved it.
   */
  async logApproved(execution: Execution): Promise<void> {
    // Someone approved them, so none is logged as Auto's own (D264).
    for (const call of execution.kept?.uses ?? [])
      await this.events.emit({ type: 'call.ran', call: { ...call, auto: null } });
  }

  /**
   * Runs a capability on the owner's accounts. A device that has not answered
   * yet is refused here with `device_waiting`; a caller that can wait for it
   * uses `attempt`.
   */
  async run(grant: Authorized, call: RunCall): Promise<RunResult> {
    const ran = await this.attempt(grant, call);
    if (isWaiting(ran))
      throw new AccessError('device_waiting', 'the device has not answered yet', {
        handle: ran.handle,
      });
    return ran;
  }

  /**
   * What an earlier attempt of a held write did, asked of its provider by the
   * write's operation ID (D244): the result `run` would have given, null when
   * the provider never had it, or `undefined` when its connector cannot say
   * (no `reconcile`). Nothing is logged here; the write's own events say how
   * it ended. Throws when the account or the provider cannot answer now.
   */
  async reconcile(
    grant: Authorized,
    call: RunCall & { operationId: string },
  ): Promise<RunResult | null | undefined> {
    const request = resolve(grant, call);
    const capability = this.capability(request.capability);
    if (capability.effect !== 'write') return undefined;
    const rows = await this.choose(request, undefined);
    const row = rows[0];
    if (!row || rows.length !== 1) return undefined;
    if (row.status !== 'active') throw new AccessError('reconnect_required', row.label);
    const output = await this.withAccount(row, request, async (context, served) => {
      if (!served.reconcile) return undefined;
      const parsed = served.input.safeParse(request.input);
      if (!parsed.success) return undefined;
      const found: unknown = await served.reconcile(context, parsed.data);
      if (found === null) return null;
      const checked = served.output.safeParse(found);
      if (!checked.success)
        throw new AccessError('invalid_response', 'connector output does not match its schema');
      return checked.data;
    });
    if (output === undefined || output === null) return output;
    return {
      accounts: [ref(row)],
      skipped: [],
      output: without(
        output as Record<string, unknown>,
        this.omitted(request.capability, request.terms),
      ),
    };
  }

  /**
   * Runs as `run` does, except that a device account that has not answered
   * yet comes to `RunWaiting`, which is neither a use nor a failure: nothing
   * is logged for it until the device answers.
   */
  async attempt(grant: Authorized, call: RunCall): Promise<RunResult | RunWaiting> {
    const resolved = resolve(grant, call);
    // A read someone checks first is a use once it is approved, not when it runs (D255).
    const held = holds(resolved) ? ([] as HeldUse[]) : undefined;
    try {
      return await this.attemptOn(resolved, this.logger(resolved, undefined, held), held);
    } catch (error) {
      await this.writeHeld(held);
      throw error;
    }
  }

  private async attemptOn(
    resolved: RunRequest,
    log: ReturnType<Access['logger']>,
    held: HeldUse[] | undefined,
  ): Promise<RunResult | RunWaiting> {
    let rows: Connection[];
    let list: RecordList | undefined;
    let paging: Paging | null;
    let request: RunRequest;
    try {
      list = this.capability(resolved.capability).list;
      rows = await this.choose(resolved, list);
      request = { ...resolved, windows: await this.windowsOf(resolved, rows) };
      paging = await this.paging(request, list, rows);
      await this.limit(request, list, rows);
    } catch (error) {
      const failure = asFailure(error);
      await log(failure?.reason ?? 'error', null, null);
      throw failure ?? error;
    }

    if (rows.length === 1) {
      const row = rows[0]!;
      const inactive = row.status !== 'active';
      try {
        if (inactive) throw new AccessError('reconnect_required', row.label);
        let input = request.input;
        if (paging?.positions && list?.cursor) {
          const position = paging.positions[row.id];
          if (position === undefined) throw bindingChanged();
          input = { ...(request.input as object), [list.cursor.input]: position };
        }
        const issued: Issued = {};
        const output = await this.runOn(row, request, input, issued);
        await log('ok', row.id, count(list, output), output);
        if (!list) {
          // Only a list is kept, so nothing else waits for a check.
          await this.writeHeld(held);
          return {
            accounts: [ref(row)],
            skipped: [],
            output: without(
              output as Record<string, unknown>,
              this.omitted(request.capability, request.terms),
            ),
            ...(issued.handle ? { handle: issued.handle } : {}),
            ...(issued.checked ? { checked: true } : {}),
            ...kept(request, [row]),
          };
        }
        const answered = [{ row, output }];
        const merged = this.merge(list, answered, {}, await this.next(list, answered, paging));
        const omitted = this.omitted(request.capability, request.terms);
        return {
          accounts: [ref(row)],
          skipped: [],
          output: shown(list, request.input, merged, omitted),
          ...(await this.keep(request, list, answered, [], merged, held)),
          ...(issued.handle ? { handle: issued.handle } : {}),
          ...(issued.checked ? { checked: true } : {}),
          ...kept(request, [row]),
        };
      } catch (error) {
        // A device that has not answered yet is not a use; its answer is.
        if (error instanceof NotAnswered) return { status: 'waiting', handle: error.handle };
        const failure = asFailure(error);
        await log(failure?.reason ?? 'error', row.id, null);
        throw failure ?? error;
      }
    }

    // A merged read over several accounts.
    const fanOut = list!;
    const positions = paging?.positions ?? null;
    const pending = positions ? rows.filter((row) => Object.hasOwn(positions, row.id)) : rows;
    if (positions && pending.length === 0) {
      const refusal = bindingChanged();
      await log(refusal.reason, null, null);
      throw refusal;
    }
    const settled = await Promise.all(
      pending.map(async (row) => {
        try {
          if (row.status !== 'active') throw new AccessError('reconnect_required', row.label);
          const input =
            positions && fanOut.cursor
              ? { ...(request.input as object), [fanOut.cursor.input]: positions[row.id] }
              : request.input;
          const output = await this.runOn(row, request, input, {}, true);
          await log('ok', row.id, count(fanOut, output), output);
          return { row, output };
        } catch (error) {
          // A device a further page follows that has not answered: left out, as a late one is.
          const failure =
            error instanceof NotAnswered
              ? new AccessError('device_waiting', 'the device has not answered yet')
              : asFailure(error);
          await log(failure?.reason ?? 'error', row.id, null);
          // A wrong argument is wrong for every account; say so rather than skip them all.
          if (!failure || failure.reason === 'invalid_input') throw failure ?? error;
          return { row, failure };
        }
      }),
    );
    const answered = settled.filter(
      (s): s is { row: Connection; output: unknown } => 'output' in s,
    );
    const skipped = settled
      .filter((s): s is { row: Connection; failure: AccessError } => 'failure' in s)
      .map((s) => ({ ...ref(s.row), reason: s.failure.reason }));
    if (answered.length === 0) {
      const first = settled.find((s) => 'failure' in s) as { failure: AccessError };
      throw first.failure;
    }
    const next = await this.next(fanOut, answered, paging);
    const merged = this.merge(fanOut, answered, { skipped }, next);
    const omitted = this.omitted(request.capability, request.terms);
    return {
      accounts: answered.map((s) => ref(s.row)),
      skipped,
      output: shown(fanOut, request.input, merged, omitted),
      ...(await this.keep(
        request,
        fanOut,
        answered,
        skipped.map((s) => ({ connectionId: s.id, reason: s.reason })),
        merged,
        held,
      )),
      ...kept(
        request,
        answered.map((s) => s.row),
      ),
    };
  }

  /**
   * Keeps a read that ran: each account's record IDs, the ones returned in
   * full, a digest per record of what opening it must match, and a digest of
   * all it returned. Nothing is kept for a capability that cannot be read
   * again by ID, or when the store fails. A read held for someone to check
   * keeps the uses `held` holds back, to write once it is approved (D255);
   * any other read writes them now.
   */
  private async keep(
    request: RunRequest,
    list: RecordList,
    answered: { row: Connection; output: unknown }[],
    skipped: Kept['skipped'],
    merged: Record<string, unknown>,
    held?: HeldUse[],
  ): Promise<{ execution?: KeptRef }> {
    const kept = await this.keepRead(request, list, answered, skipped, merged, held);
    await this.writeHeld(held);
    return kept;
  }

  private async keepRead(
    request: RunRequest,
    list: RecordList,
    answered: { row: Connection; output: unknown }[],
    skipped: Kept['skipped'],
    merged: Record<string, unknown>,
    held: HeldUse[] | undefined,
  ): Promise<{ execution?: KeptRef }> {
    const { executions } = this.options;
    if (!executions || !request.keep) return {};
    // Kept only when every account can read it again by ID; a device cannot (D19).
    const recalls = (row: Connection) => this.capabilityOn(row, request.capability).keep;
    if (!answered.every(({ row }) => recalls(row))) return {};
    const parts: KeptPart[] = await Promise.all(
      answered.map(async ({ row, output }) => {
        // Each account's own connector says which records it keeps in full and what opening adds.
        const keep = recalls(row)!;
        const records = recordsOf(list, output);
        const ids = records.map((r) => String(r.id));
        const details = keep.details;
        return {
          connectionId: row.id,
          ids,
          full: ids.filter((_, i) => !keep.full || keep.full(records[i]!)),
          details: details
            ? await Promise.all(records.map((r) => digestOf(without(r, details.fields))))
            : records.map(() => null),
          cursor: list.cursor
            ? (((output as Record<string, unknown>)[list.cursor.output] as string | null) ?? null)
            : null,
          digest: await digestOf(output),
        };
      }),
    );
    // Where each released record came from, as [part, index in that part].
    const at = new Map<string, [number, number]>();
    parts.forEach((part, p) =>
      part.ids.forEach((id, i) => at.set(`${part.connectionId}\n${id}`, [p, i])),
    );
    const order = recordsOf(list, merged).map(
      (r): [number, number] => at.get(`${String(r.account_id)}\n${String(r.id)}`) ?? [0, 0],
    );
    const now = this.now();
    const end = new Date(now.getTime() + KEEP_MS);
    const until = request.keep.until;
    const expiresAt = until && until < end ? until : end;
    // The holder checks first when they asked to,
    // then the owner if they check too; someone checking their own data once.
    const holderId = request.requesterId ?? request.ownerId;
    const holderChecks = request.keep.review === true;
    const ownerChecks = request.ownerChecks === true;
    try {
      const { execution, created } = await executions.create(
        {
          ownerId: request.ownerId,
          holderId,
          clientId: request.keep.clientId,
          permissionId: request.permissionId ?? null,
          capability: request.capability,
          fingerprint: request.keep.fingerprint,
          parentId: null,
          recordIndex: null,
          kept: {
            input: request.input as Record<string, unknown>,
            parts,
            skipped,
            order,
            ...(held?.length ? { uses: [...held] } : {}),
          },
          expiresAt,
          review: holderChecks || ownerChecks ? 'pending' : null,
          reviewerId: holderChecks ? holderId : request.ownerId,
          thenOwner: holderChecks && ownerChecks && holderId !== request.ownerId,
          ...(request.auto ? { auto: request.auto } : {}),
          ...(request.keep.purpose ? { purpose: request.keep.purpose } : {}),
        },
        now,
      );
      if (created)
        await this.events.read(execution, execution.review === 'pending' ? 'held' : 'succeeded', {
          traceId: request.traceId ?? null,
        });
      // Held now: its uses wait on the row until it is approved.
      if (created && execution.review === 'pending') held?.splice(0);
      const opens = answered.some(({ row }) => recalls(row)!.details);
      return { execution: this.ref(execution, opens ? 'states' : null) };
    } catch (error) {
      console.error('keeping a read failed', error);
      return {};
    }
  }

  /** A kept read as results name it, with each record's state when records open in full. */
  private ref(execution: Execution, details: 'states' | null): KeptRef {
    const kept = execution.kept;
    return {
      id: execution.id,
      expiresAt: execution.expiresAt,
      details:
        details && kept
          ? kept.order.map(([p, i]) => {
              const part = kept.parts[p]!;
              return part.full.includes(part.ids[i]!) ? 'loaded' : 'deferred';
            })
          : null,
    };
  }

  /** Whether a kept read's accounts are all still there and active, as reading it again needs. */
  async reachable(execution: Execution): Promise<boolean> {
    if (!execution.kept) return true;
    try {
      await this.partRows(execution, execution.kept);
      return true;
    } catch (error) {
      if (error instanceof AccessError) return false;
      throw error;
    }
  }

  /** The account rows a kept read's parts name, in their order; refuses a missing or inactive one. */
  private async partRows(execution: Execution, kept: Kept): Promise<Connection[]> {
    const serving = await this.options.connections.serving(
      execution.ownerId,
      execution.capability,
      { includeInactive: true },
    );
    return kept.parts.map((part) => {
      const row = serving.find((r) => r.id === part.connectionId);
      if (!row) throw new AccessError('not_connected', execution.capability);
      if (row.status !== 'active') throw new AccessError('reconnect_required', row.label);
      return row;
    });
  }

  /**
   * A kept read, read again by ID: the same output as when it ran, or
   * `review_content_changed` when the provider now returns something else.
   * Not logged again: Activity shows a read once, however often it
   * is released. For a record opened from a read, that record opened again.
   */
  /**
   * What a pending read would return from one of the owner's own accounts,
   * for the owner alone (the owner's preview): the request's exact inputs,
   * a few records from a few small pages, nothing logged or kept, and a
   * provider failure a note rather than an error. A write is never run.
   */
  async preview(request: PreviewRequest): Promise<PreviewResult> {
    const capability = this.capability(request.capability);
    // A change to records the owner has shows them as they are now (D261); any other write, its inputs only.
    if (capability.effect !== 'read' && !capability.targets)
      return { outcome: 'action', count: null, sample: [], note: PREVIEW_NOTES.action };
    const unavailable: PreviewResult = {
      outcome: 'unavailable',
      count: null,
      sample: [],
      note: PREVIEW_NOTES.unavailable,
    };
    const serving = await this.options.connections.serving(request.ownerId, request.capability, {
      includeInactive: true,
    });
    const row = serving.find((r) => r.id === request.connectionId);
    if (!row) throw new AccessError('not_connected', request.capability);
    if (row.status !== 'active') throw new AccessError('reconnect_required', row.label);
    if (capability.effect !== 'read') return this.previewTargets(request, row, unavailable);
    const list = capability.list;
    let input = {
      ...(request.input as Record<string, unknown>),
      ...(list?.pageSize ? { [list.pageSize]: PREVIEW_RECORDS } : {}),
    };
    // As approving it would read: kept to the account's window, unless it names its own time outside it (D249).
    const windows = await this.windowsOf(request, [row]);
    try {
      const seen = new Set<unknown>();
      for (let page = 1; ; page++) {
        const terms = request.bindings ? { bindings: request.bindings } : {};
        const output = (await this.withAccount(
          row,
          { ...request, terms, windows },
          async (context, capability) => {
            const parsed = capability.input.safeParse(input);
            if (!parsed.success) throw new AccessError('invalid_input', parsed.error.message);
            const output: unknown = await capability.run(context, parsed.data);
            const checked = capability.output.safeParse(output);
            if (!checked.success)
              throw new AccessError(
                'invalid_response',
                'connector output does not match its schema',
              );
            return checked.data;
          },
        )) as Record<string, unknown>;
        // A read that is not a list is one record of its own.
        if (!list)
          return { outcome: 'results', count: 1, sample: [output], note: PREVIEW_NOTES.results };
        const records = recordsOf(list, shown(list, input, output));
        const next = list.cursor ? (output[list.cursor.output] ?? null) : null;
        if (records.length) {
          const sample = records.slice(0, PREVIEW_RECORDS);
          const count = next === null ? sample.length : null;
          return { outcome: 'results', count, sample, note: PREVIEW_NOTES.results };
        }
        if (next === null)
          return { outcome: 'none', count: 0, sample: [], note: PREVIEW_NOTES.none };
        // A provider page can come back empty after its own filtering; look a little further.
        if (page === PREVIEW_PAGES || seen.has(next))
          return { outcome: 'none', count: null, sample: [], note: PREVIEW_NOTES.noneRecent };
        seen.add(next);
        input = { ...input, [list.cursor!.input]: next };
      }
    } catch (error) {
      // The reason only, never provider data. Anything else is logged, and the
      // owner still sees the request.
      const failure = asFailure(error);
      if (failure) console.warn('owner preview unavailable', request.capability, failure.reason);
      else console.error('owner preview failed', request.capability, error);
      return unavailable;
    }
  }

  /**
   * What a change would touch, read from one of the owner's own accounts for
   * the owner alone (D261): the capability's `targets` with the request's
   * exact inputs, nothing logged or kept, and nothing changed.
   */
  private async previewTargets(
    request: PreviewRequest,
    row: Connection,
    unavailable: PreviewResult,
  ): Promise<PreviewResult> {
    try {
      const terms = request.bindings ? { bindings: request.bindings } : {};
      const records = await this.withAccount(
        row,
        { ...request, terms },
        async (context, capability) => {
          const parsed = capability.input.safeParse(request.input);
          if (!parsed.success) throw new AccessError('invalid_input', parsed.error.message);
          return capability.targets ? await capability.targets(context, parsed.data) : [];
        },
      );
      if (!records.length)
        return { outcome: 'none', count: 0, sample: [], note: PREVIEW_NOTES.targetsNone };
      return {
        outcome: 'results',
        count: records.length,
        sample: records.slice(0, PREVIEW_TARGETS),
        note: PREVIEW_NOTES.targets,
      };
    } catch (error) {
      const failure = asFailure(error);
      if (failure) console.warn('owner preview unavailable', request.capability, failure.reason);
      else console.error('owner preview failed', request.capability, error);
      return unavailable;
    }
  }

  async recall(
    grant: Authorized,
    execution: Execution,
    signal?: AbortSignal,
    unlock?: AgentUnlock,
  ): Promise<RunResult> {
    const capability = this.capability(execution.capability);
    const { list } = capability;
    const kept = execution.kept;
    if (!list) throw new AccessError('result_unavailable', execution.capability);
    if (!kept || execution.expiresAt <= this.now())
      throw new AccessError('result_expired', 'reads are kept for 10 minutes');
    const under = resolveKept(grant, execution, {
      actor: '',
      capability: execution.capability,
      input: undefined,
    });
    const rows = await this.partRows(execution, kept);
    const request = {
      capability: execution.capability,
      signal,
      unlock,
      permissionId: under.permissionId,
      terms: under.terms,
    };
    const answered = await Promise.all(
      kept.parts.map(async (part, p) => {
        const row = rows[p]!;
        let output: unknown;
        // Each account's records are read again by its own connector.
        const own = this.capabilityOn(row, execution.capability).keep;
        if (!own) throw new AccessError('result_unavailable', execution.capability);
        if (execution.parentId && own.details) {
          const record = await this.withAccount(row, request, (context) =>
            own.details!.open(context, kept.input, part.ids[0]!),
          );
          if ((await digestOf(record)) !== part.digest) throw changed();
          output = { [list.records]: [record] };
        } else {
          const raw = await this.withAccount(row, request, (context) =>
            own.recall(context, kept.input, { ids: part.ids, full: part.full }),
          );
          const checked = capability.output.safeParse(raw);
          if (!checked.success)
            throw new AccessError('invalid_response', 'connector output does not match its schema');
          output = checked.data;
          if (list.cursor) (output as Record<string, unknown>)[list.cursor.output] = part.cursor;
          if ((await digestOf(output)) !== part.digest) throw changed();
        }
        return { row, output };
      }),
    );
    const skipped = await this.skippedOf(execution, kept);
    const omitted = this.omitted(execution.capability, under.terms);
    const cursor = await this.recalledCursor(execution, kept, list, answered);
    return {
      accounts: rows.map(ref),
      skipped,
      output: shown(list, kept.input, this.merge(list, answered, { skipped }, cursor), omitted),
      execution: this.ref(
        execution,
        !execution.parentId &&
          rows.some((row) => this.capabilityOn(row, execution.capability).keep?.details)
          ? 'states'
          : null,
      ),
    };
  }

  /** The accounts a kept read left out, named as they are now. */
  private async skippedOf(execution: Execution, kept: Kept) {
    if (kept.skipped.length === 0) return [];
    const rows = await this.options.connections.serving(execution.ownerId, execution.capability, {
      includeInactive: true,
    });
    return kept.skipped.map((s) => {
      const row = rows.find((r) => r.id === s.connectionId);
      return {
        id: s.connectionId,
        connector: row?.connector ?? '',
        label: row?.label ?? '',
        reason: s.reason,
      };
    });
  }

  /**
   * One record of a kept read: the account it came from, its provider ID and
   * the digest it was listed with. Refuses a read that is no longer kept or
   * an index past its end. The read's caller checks who may use it first.
   */
  async record(
    execution: Execution,
    recordIndex: number,
  ): Promise<{ row: Connection; id: string; full: boolean; listed: string | null }> {
    const kept = execution.kept;
    if (!kept || execution.expiresAt <= this.now())
      throw new AccessError('result_unavailable', 'reads are kept for 10 minutes');
    const place = kept.order[recordIndex];
    if (!place) throw new AccessError('record_not_found', `the read has ${kept.order.length}`);
    const [p, i] = place;
    const part = kept.parts[p]!;
    const [row] = await this.partRows(execution, { ...kept, parts: [part] });
    const id = part.ids[i]!;
    return { row: row!, id, full: part.full.includes(id), listed: part.details[i] ?? null };
  }

  /**
   * Runs `body` on the account a kept read's record came from, with the
   * record's provider ID and the read's inputs, and logs it in the owner's
   * access log as one record read; never an ID the caller gives. For
   * `get_record_details` and anything else that reads one kept record again,
   * such as an attachment; check what it reads with `matches`. `download`
   * logs it as a `download` instead, with the parts and size it gives.
   */
  async onRecord<T>(
    grant: Authorized,
    execution: Execution,
    recordIndex: number,
    request: RecordCall,
    /** Called with the account's own capability, whose `keep` reads the record (`capabilityOn`). */
    body: (
      context: RunContext<unknown>,
      id: string,
      input: Record<string, unknown>,
      capability: Capability<unknown>,
    ) => Promise<T>,
    download?: (value: T) => { fields: string[]; bytes: number },
    /** Holds a successful read's use back for a record held for someone to check (D255). */
    held?: HeldUse[],
  ): Promise<{ value: T; account: AccountRef }> {
    const { row, id } = await this.record(execution, recordIndex);
    const input = execution.kept!.input;
    const under = resolveKept(grant, execution, {
      actor: request.actor,
      capability: execution.capability,
      input,
      traceId: request.traceId,
    });
    const log = this.logger(under, download ? { action: 'download' } : undefined, held);
    try {
      const value = await this.withAccount(
        row,
        {
          capability: execution.capability,
          signal: request.signal,
          unlock: request.unlock,
          permissionId: under.permissionId,
          terms: under.terms,
        },
        (context, capability) => body(context, id, input, capability),
      );
      await log('ok', row.id, 1, value, download?.(value));
      return { value, account: ref(row) };
    } catch (error) {
      const failure = asFailure(error);
      await log(failure?.reason ?? 'error', row.id, null);
      throw failure ?? error;
    }
  }

  /**
   * Whether a record read again in full is still the one the kept read
   * listed, leaving out the fields opening adds (`keep.details.fields`).
   * Refuse with `review_content_changed` when it is not.
   */
  async matches(
    execution: Execution,
    recordIndex: number,
    record: Record<string, unknown>,
  ): Promise<boolean> {
    const { row, listed } = await this.record(execution, recordIndex);
    const details = this.capabilityOn(row, execution.capability).keep?.details;
    if (!details || !listed) return false;
    return (await digestOf(without(record, details.fields))) === listed;
  }

  /**
   * Opens one record of a kept read in full and keeps it as a read of its own
   * (`get_record_details`). Refused with `review_content_changed` when the
   * record no longer matches its listing. The read's caller checks who may
   * open it first; a record the read returned in full, or one opened before,
   * is the caller's to recall.
   */
  async open(
    grant: Authorized,
    parent: Execution,
    recordIndex: number,
    request: RecordCall & {
      clientId: string;
      /** Held for this person to check first, the owner after when `thenOwner`. */
      review?: { reviewerId: Id<'user'>; thenOwner: boolean } | undefined;
    },
  ): Promise<RunResult> {
    // A record someone checks first is a use once it is approved (D255).
    const held = request.review ? ([] as HeldUse[]) : undefined;
    try {
      return await this.openRecord(grant, parent, recordIndex, request, held);
    } finally {
      await this.writeHeld(held);
    }
  }

  private async openRecord(
    grant: Authorized,
    parent: Execution,
    recordIndex: number,
    request: RecordCall & {
      clientId: string;
      review?: { reviewerId: Id<'user'>; thenOwner: boolean } | undefined;
    },
    held: HeldUse[] | undefined,
  ): Promise<RunResult> {
    const { list } = this.capability(parent.capability);
    const { row: account } = await this.record(parent, recordIndex);
    const details = this.capabilityOn(account, parent.capability).keep?.details;
    if (!details || !list) throw new AccessError('details_not_shared', parent.capability);
    const { value: record } = await this.onRecord(
      grant,
      parent,
      recordIndex,
      request,
      async (context, id, input, capability) => {
        const opened = await capability.keep!.details!.open(context, input, id);
        if (!(await this.matches(parent, recordIndex, opened))) throw changed();
        return opened;
      },
      undefined,
      held,
    );
    const { row, id, listed } = await this.record(parent, recordIndex);
    const { execution, created } = await this.options.executions!.create(
      {
        ownerId: parent.ownerId,
        holderId: parent.holderId,
        clientId: request.clientId,
        permissionId: parent.permissionId,
        capability: parent.capability,
        fingerprint: parent.fingerprint,
        parentId: parent.id,
        recordIndex,
        kept: {
          input: parent.kept!.input,
          parts: [
            {
              connectionId: row.id,
              ids: [id],
              full: [id],
              details: [listed],
              cursor: null,
              digest: await digestOf(record),
            },
          ],
          skipped: [],
          order: [[0, 0]],
          ...(held?.length ? { uses: [...held] } : {}),
        },
        expiresAt: parent.expiresAt,
        ...(request.review
          ? {
              review: 'pending' as const,
              reviewerId: request.review.reviewerId,
              thenOwner: request.review.thenOwner,
            }
          : {}),
        ...(request.auto ? { auto: request.auto } : {}),
        // Opened from that read, for the reason it was made.
        ...(parent.purpose ? { purpose: parent.purpose } : {}),
      },
      this.now(),
    );
    if (created)
      await this.events.read(execution, execution.review === 'pending' ? 'held' : 'succeeded', {
        traceId: request.traceId ?? null,
      });
    // Held now: its use waits on the row until it is approved.
    if (created && execution.review === 'pending') held?.splice(0);
    return {
      accounts: [ref(row)],
      skipped: [],
      output: shown(
        list,
        parent.kept!.input,
        this.merge(list, [{ row, output: { [list.records]: [record] } }], {}, null),
        this.omitted(parent.capability, termsOf(grant)),
      ),
      execution: this.ref(execution, null),
    };
  }

  /**
   * The accounts a call would run on under a grant, or why it cannot run: a
   * write's account is checked before the write is held (`account_required`).
   */
  async accounts(
    grant: Authorized,
    call: Pick<RunCall, 'capability' | 'account'>,
  ): Promise<Connection[]> {
    const request = resolve(grant, { ...call, actor: '', input: undefined });
    return this.choose(request, this.capability(call.capability).list);
  }

  /** Refuses a run under a permission the limiter holds back, with how many records it would read. */
  private async limit(
    request: RunRequest,
    list: RecordList | undefined,
    rows: Connection[],
  ): Promise<void> {
    if (!request.permissionId || !this.options.shouldThrottle) return;
    let records = 1;
    if (list?.pageSize) {
      const parsed = this.capability(request.capability).input.safeParse(request.input);
      const size = parsed.success ? (parsed.data as Record<string, unknown>)[list.pageSize] : null;
      if (typeof size === 'number') records = size;
    }
    const retryAfter = await throttled(this.options.shouldThrottle, {
      kind: 'grant',
      grantId: request.permissionId,
      ownerId: request.ownerId,
      holderId: request.requesterId ?? request.ownerId,
      capability: request.capability,
      records,
      connectionIds: rows.map((row) => row.id),
    });
    if (retryAfter !== null) throw new AccessError('rate_limited', undefined, { retryAfter });
  }

  /**
   * Whether a read names its own time outside the search window of any of
   * the owner's accounts it may read (D249): one it names, or every one
   * that serves it. Such a read runs as asked only under a permission its
   * owner approved for that time.
   */
  async outsideWindow(
    ownerId: Id<'user'>,
    capabilityId: string,
    input: Record<string, unknown>,
    options: { account?: string | undefined; connectionIds?: readonly string[] | undefined } = {},
  ): Promise<boolean> {
    const capability = this.capability(capabilityId);
    if (capability.effect !== 'read' || !capability.window) return false;
    const bounds = capability.window.bounds(input);
    if (!bounds) return false;
    const windows = await this.options.connections.windows(ownerId, capability.kind);
    if (windows.size === 0) return false;
    const wanted = options.account?.trim().toLowerCase();
    const rows = (await this.options.connections.serving(ownerId, capabilityId)).filter(
      (row) =>
        (!options.connectionIds || options.connectionIds.includes(row.id)) &&
        (!wanted || row.id === options.account || row.label.toLowerCase() === wanted),
    );
    const now = this.now();
    return rows.some((row) => {
      const window = windows.get(row.id);
      return window !== undefined && outsideOf(bounds, windowDays(window, now));
    });
  }

  /**
   * The days each account's read keeps to (D249): the search window the
   * owner set on its kind of data there, resolved for today. None for a
   * write, a capability whose records have no time, or a read whose own time
   * outside the window the owner approved.
   */
  private async windowsOf(
    request: Pick<RunRequest, 'ownerId' | 'capability' | 'outsideApproved'>,
    rows: Connection[],
  ): Promise<Map<string, WindowDays>> {
    const capability = this.capability(request.capability);
    const days = new Map<string, WindowDays>();
    if (capability.effect !== 'read' || !capability.window || request.outsideApproved) return days;
    const windows = await this.options.connections.windows(request.ownerId, capability.kind);
    for (const row of rows) {
      const window = windows.get(row.id);
      if (window) days.set(row.id, windowDays(window, this.now()));
    }
    return days;
  }

  /** The accounts a request runs on, or why it cannot run. */
  private async choose(
    request: Pick<RunRequest, 'ownerId' | 'capability' | 'connectionIds' | 'account'>,
    list: RecordList | undefined,
  ): Promise<Connection[]> {
    const capability = this.capability(request.capability);
    const serving = await this.options.connections.serving(request.ownerId, request.capability, {
      includeInactive: true,
    });
    const allowed = request.connectionIds;
    const rows = allowed ? serving.filter((row) => allowed.includes(row.id)) : serving;
    if (rows.length === 0) throw new AccessError('not_connected', request.capability);
    if (request.account) {
      const wanted = request.account.trim().toLowerCase();
      const named = (r: Connection) => r.id === request.account || r.label.toLowerCase() === wanted;
      const row = rows.find(named);
      if (!row && serving.some(named))
        throw new AccessError(
          'account_not_granted',
          `the accounts are ${names(rows)}`,
          choices(rows),
        );
      if (!row)
        throw new AccessError(
          'unknown_account',
          `${request.account} is not connected; the accounts are ${names(rows)}`,
        );
      return [row];
    }
    if (rows.length === 1) return rows;
    if (capability.effect === 'write' || !list)
      throw new AccessError('account_required', `name one of ${names(rows)}`, choices(rows));
    // A merged read skips accounts that need reconnecting, unless none is active.
    return rows;
  }

  /**
   * The cursor fingerprint of a read: its capability, its inputs as the
   * capability reads them (defaults filled in, so a page size left out is
   * its default) without the cursor, and the accounts it reads.
   */
  private fingerprint(
    capability: string,
    input: unknown,
    field: string,
    accounts: string[],
  ): Promise<string> {
    const given = typeof input === 'object' && input !== null ? input : {};
    const { [field]: _, ...rest } = given as Record<string, unknown>;
    const parsed = this.capability(capability).input.safeParse(rest);
    const read = parsed.success ? (parsed.data as Record<string, unknown>) : rest;
    return cursorFingerprint(capability, read, accounts);
  }

  /**
   * A list read's paging, bound to the run's grant, caller and read, with the
   * cursor the input carries checked (`./cursor.ts`), or refused. Null for
   * a capability that does not page.
   */
  private async paging(
    request: RunRequest,
    list: RecordList | undefined,
    rows: Connection[],
  ): Promise<Paging | null> {
    if (!list?.cursor) return null;
    const field = list.cursor.input;
    const binding: CursorBinding = {
      grant: request.shareLinkId
        ? `link:${request.shareLinkId}`
        : grantOf(request.permissionId, request.ownerId),
      person: request.requesterId ?? request.ownerId,
      client: request.actor,
      fingerprint: await this.fingerprint(
        request.capability,
        request.input,
        field,
        rows.map((row) => row.id),
      ),
    };
    const given =
      typeof request.input === 'object' && request.input !== null
        ? (request.input as Record<string, unknown>)[field]
        : undefined;
    if (typeof given !== 'string')
      return { binding, started: Math.floor(this.now().getTime() / 1000), positions: null };
    const state = await this.cursors.parse(given, binding);
    return { binding, started: state.started, positions: state.positions };
  }

  /** The next cursor of a list read's page, sealed for its caller; null on its last page. */
  private async next(
    list: RecordList,
    answered: { row: Connection; output: unknown }[],
    paging: Paging | null,
  ): Promise<string | null> {
    if (!paging) return null;
    return this.cursors.issue(paging.binding, positionsOf(list, answered), paging.started);
  }

  /**
   * The next cursor of a kept read read again, sealed for the person and
   * assistant it was read for: a further page keeps the fingerprint and clock
   * of the cursor it continued; a first page is bound to its inputs and the
   * accounts it read, with its clock from when it ran.
   */
  private async recalledCursor(
    execution: Execution,
    kept: Kept,
    list: RecordList,
    answered: { row: Connection; output: unknown }[],
  ): Promise<string | null> {
    const positions = positionsOf(list, answered);
    if (!list.cursor || Object.keys(positions).length === 0) return null;
    const field = list.cursor.input;
    const binding = {
      grant: grantOf(execution.permissionId, execution.ownerId),
      person: execution.holderId,
      client: execution.clientId,
    };
    const given = kept.input[field];
    if (typeof given === 'string') {
      const state = await this.cursors.open(given);
      return this.cursors.issue(
        { ...binding, fingerprint: state.fingerprint },
        positions,
        state.started,
      );
    }
    const accounts = [
      ...kept.parts.map((part) => part.connectionId),
      ...kept.skipped.map((s) => s.connectionId),
    ];
    return this.cursors.issue(
      {
        ...binding,
        fingerprint: await this.fingerprint(execution.capability, kept.input, field, accounts),
      },
      positions,
      Math.floor(execution.createdAt.getTime() / 1000),
    );
  }

  /**
   * Runs `body` with an account's context: its settings, a fresh token, the
   * fetch and the owner's choices for it under the permission it runs under,
   * unless the admin turned its kind of data off.
   */
  private async withAccount<T>(
    row: Connection,
    request: Pick<
      RunRequest,
      'capability' | 'signal' | 'permissionId' | 'unlock' | 'operationId' | 'windows' | 'uploads'
    > & {
      /** The owner's choices to run with: the grant's terms; none for the owner's own. */
      terms?: PermissionTerms | undefined;
    },
    body: (context: RunContext<unknown>, capability: Capability<unknown>) => Promise<T>,
    device?: DeviceAsker,
  ): Promise<T> {
    const { registry, connections, fetch } = this.options;
    const now = this.options.now ?? (() => new Date());
    const configured = registry.get(row.connector)!;
    const capability = configured.definition.capabilities.find((c) => c.id === request.capability)!;
    // The switch that turns a kind of data off (D43, D77), asked here because
    // every read, write, kept read and download reaches the provider through this one call.
    const off = this.options.off?.(row.connector, capability.kind);
    if (off) throw new AccessError(`integration_disabled:${off}`, SERVICE_OFF_MESSAGE);
    // The grant's terms: every caller runs under one (D105), so nothing is looked up again.
    const { terms } = request;
    // Every call to the provider goes through the deployment's middleware
    // (D68) and, where a broker holds the account's credentials, is signed by
    // it (D104) instead of carrying a token Embassy holds.
    const base = connectorFetchFor(fetch, this.options.connectorFetch, row.connector);
    const broker = connections.broker(row.connector);
    const accountFetch: Fetch = broker
      ? async (input, init) =>
          broker.authenticate(new Request(input, init), {
            connector: row.connector,
            ownerId: row.ownerId,
            handle: await connections.handle(row, request.unlock),
            kind: capability.kind,
            next: base,
          })
      : base;
    const accessToken = broker
      ? () =>
          Promise.reject(
            new ConnectorError(
              'provider_configuration_error',
              `${row.connector}'s credentials are held by the deployment's broker; call the provider through context.http`,
            ),
          )
      : () => connections.accessToken(row, request.unlock);
    const bindings = bindingsFor(capability, row.id, terms);
    return body(
      {
        settings: configured.settings,
        account: { subject: row.subject, label: row.label },
        accessToken,
        http: connectorHttp({
          fetch: accountFetch,
          token: broker ? null : accessToken,
          // An API key goes where its connector says (header or query), not as a bearer token.
          placement: apiKeyOf(configured.definition)?.placement,
          mapError: configured.definition.mapError,
          signal: request.signal,
        }),
        fetch: accountFetch,
        now,
        signal: request.signal,
        ...(request.operationId ? { operationId: request.operationId } : {}),
        bindings,
        binding: (option) => bindingOf(bindings, option),
        window: request.windows?.get(row.id) ?? null,
        ...(request.uploads ? { uploads: request.uploads } : {}),
        ...(device ? { device } : {}),
      },
      capability,
    );
  }

  /** Whether a connector's accounts answer at once, rather than through the owner's phone. */
  answersAtOnce(connectorId: string): boolean {
    const definition = this.options.registry.get(connectorId)?.definition;
    return !definition || authTraits(definition.auth).answersAtOnce;
  }

  /**
   * Whether the owner can check each result of a read from accounts of these
   * connectors before it goes (the `before_release` guardrail): accounts that hold
   * a read themselves where the capability says so (a phone's calendar shows
   * them the events, D54), or accounts whose reads are kept and held for
   * them. Not a mix of the two, and not a read that cannot be kept.
   */
  canCheckEach(capabilityId: string, connectorIds: string[]): boolean {
    const { registry } = this.options;
    const capability = registry.capabilities().get(capabilityId);
    if (capability?.effect !== 'read' || connectorIds.length === 0) return false;
    const definitions = connectorIds.map((id) => registry.get(id)?.definition);
    const served = (d: (typeof definitions)[number]) =>
      d?.capabilities.find((c) => c.id === capabilityId);
    if (definitions.every((d) => d !== undefined && authTraits(d.auth).canHold))
      return definitions.every((d) => served(d)?.ownerChecks === true);
    return definitions.every(
      (d) => d !== undefined && !authTraits(d.auth).canHold && served(d)?.keep !== undefined,
    );
  }

  /**
   * Whether a read can wait for someone to check it: every account that can
   * serve it is kept to be shown later, or holds it itself, as a phone shows
   * its owner the answer first.
   */
  canHold(capabilityId: string): boolean {
    return this.options.registry.all().every(({ definition }) => {
      const capability = definition.capabilities.find((c) => c.id === capabilityId);
      return !capability || capability.keep !== undefined || authTraits(definition.auth).canHold;
    });
  }

  /**
   * How a run asks a device account: a new ask, or the one a page cursor or
   * `request.device` follows; `issued` gets the handle that reads the
   * answer again. In a read of several accounts a late device is left out
   * rather than waited for. None for other accounts.
   */
  private asker(
    row: Connection,
    request: RunRequest,
    issued: Issued,
    merged = false,
  ): DeviceAsker | undefined {
    const { devices, registry } = this.options;
    const definition = registry.get(row.connector)?.definition;
    if (!definition || !deviceOf(definition)) return;
    // A device connector's runs always get a device to ask, even with none set up here.
    if (!devices)
      return {
        ask: () => Promise.reject(new AccessError('invalid_response', 'no device to ask')),
      };
    const who = {
      ownerId: request.ownerId,
      connectionId: row.id,
      capability: request.capability,
      holderId: request.requesterId ?? request.ownerId,
      clientId: request.keep?.clientId ?? request.actor,
      signal: request.signal,
    };
    // Checked on the device by the owner: their own check, or their own
    // assistant held for them (Ask me). Someone else's Ask me can't be: the
    // holder never sees the owner's phone.
    const holderChecks = request.keep?.review === true;
    if (holderChecks && who.holderId !== request.ownerId)
      throw new AccessError('result_unavailable', 'only the owner can check a read of their phone');
    const review = holderChecks || request.ownerChecks === true;
    return {
      ask: async (question, options = {}) => {
        const follow = options.follow ?? request.device?.handle;
        if (!follow && review && question.kind !== 'read')
          throw new AccessError('result_unavailable', 'this device cannot show its answer first');
        const got = follow
          ? await devices.follow(follow, who)
          : await devices.ask({
              ...who,
              question: review ? { ...question, review: true } : question,
              permissionId: request.permissionId ?? null,
              withdrawIfLate: options.withdrawIfLate || merged,
            });
        if (got && 'waiting' in got) throw new NotAnswered(got.handle);
        if (got) {
          issued.handle = got.handle;
          if (got.question.review === true) issued.checked = true;
        }
        return got;
      },
    };
  }

  private async runOn(
    row: Connection,
    request: RunRequest,
    rawInput: unknown,
    issued: Issued = {},
    merged = false,
  ): Promise<unknown> {
    // An account that cannot hold a read for its owner to check (as a phone
    // shows it first) is checked as a kept read, held until the owner
    // decides: one that cannot be kept cannot wait for them.
    const definition = this.options.registry.get(row.connector)?.definition;
    if (
      request.ownerChecks &&
      !(definition && authTraits(definition.auth).canHold) &&
      !(
        this.options.executions &&
        request.keep &&
        definition?.capabilities.find((c) => c.id === request.capability)?.keep
      )
    )
      throw new AccessError(
        'result_unavailable',
        'this read cannot wait for the owner to check it',
      );
    return this.withAccount(
      row,
      request,
      async (context, capability) => {
        const parsed = capability.input.safeParse(rawInput);
        if (!parsed.success)
          throw new AccessError(
            'invalid_input',
            parsed.error.issues.map((i) => i.message).join('; '),
          );
        const output: unknown = await capability.run(context, parsed.data);
        const checked = capability.output.safeParse(output);
        if (!checked.success)
          throw new AccessError('invalid_response', 'connector output does not match its schema');
        return checked.data;
      },
      this.asker(row, request, issued, merged),
    );
  }

  /**
   * Combines the outputs of a list read: records tagged with their account and
   * ordered, the other fields from the first account, and `cursor`, the one
   * sealed cursor that carries each account's own (`next`).
   */
  private merge(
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
}

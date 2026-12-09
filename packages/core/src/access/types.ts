import type { ConnectorRegistry, Fetch, ResolvedUpload, WindowDays } from '@embassys/connector-sdk';
import type { AccountChoice } from '../errors.ts';
import type {
  AccessLogStore,
  AuditStore,
  AutoDecision,
  Execution,
  ExecutionStore,
  Id,
  PermissionTerms,
} from '@embassys/storage';
import type { AgentUnlock } from '../account-locks.ts';
import type { ConnectorFetch, Connections } from '../connections.ts';
import type { CursorBinding } from '../cursor.ts';
import type { Devices } from '../devices.ts';
import type { AccessEvents } from '../events.ts';
import {
  grantAccounts,
  holderOf,
  isAuthorized,
  ownerOf,
  permissionIdOf,
  termsOf,
  type Authorized,
} from '../grant.ts';
import type { ShouldThrottle } from '../throttle.ts';
import type { Vault } from '../vault.ts';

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
  /**
   * Per-call binding overrides (e.g. `{ calendars: [id] }` chosen on an own-agent
   * write). Merged over the permission's bindings for this run only.
   */
  bindings?: Record<string, unknown> | undefined;
}

/** Candidate accounts and optional sub-destinations (such as calendars) for a write. */
export interface WriteChoices {
  /** Optional tool input field for sub-destinations (e.g. `calendar`); null for account-only choices. */
  field: string | null;
  /** Plain singular noun shown to the person (e.g. `calendar` or `account`). */
  noun: string;
  /** Preselected option index when unambiguous (primary destination on a single account); null otherwise. */
  defaultIndex: number | null;
  /** Candidate options, primary first within each account. */
  options: AccountChoice[];
}

/**
 * Who reads a record of a kept read again (`Access.onRecord`, `open`): the
 * grant it is read under names the owner, the person asking and the terms.
 */
export type RecordCall = Pick<RunCall, 'actor' | 'traceId' | 'signal' | 'unlock' | 'auto'>;

/** A call with what its grant says, as a run reads it; made only by `resolve`. */
export interface RunRequest extends RunCall {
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
export function resolve(grant: Authorized, call: RunCall): RunRequest {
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
export function resolveKept(grant: Authorized, execution: Execution, call: RunCall): RunRequest {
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
export interface Issued {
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
export class NotAnswered extends Error {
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
export const PREVIEW_RECORDS = 3;
export const PREVIEW_PAGES = 5;
/** A change's preview shows everything it names, up to this many records (D261). */
export const PREVIEW_TARGETS = 25;
export const PREVIEW_NOTES = {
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
export interface Paging {
  binding: CursorBinding;
  /** When the read's first page ran, in seconds. */
  started: number;
  /** Each account's page token from the cursor given, by connection ID; null on a first page. */
  positions: Record<string, string> | null;
}

/** What the requester and the owner are told about a service the admin turned off. */
export const SERVICE_OFF_MESSAGE =
  "This server's admin has turned this service off. Nothing was read or sent.";

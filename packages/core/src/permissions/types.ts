/**
 * The permission layer's public shapes: who calls, what a call comes to, an
 * owner's decision, the views either side lists, and the options `Permissions`
 * is built with. See `../permissions.ts`.
 */
import type {
  Action,
  ActionStatus,
  ActionStore,
  AttachmentUploadStore,
  BlobStore,
  ExecutionStore,
  Atomic,
  Id,
  KeyStore,
  Permission,
  PermissionStore,
} from '@embassys/storage';
import type { Access, KeptRef, RunResult } from '../access.ts';
import type { Auto } from './auto.ts';
import type { Connections } from '../connections.ts';
import type { Decisions, MayHold } from '../decisions.ts';
import type { Devices } from '../devices.ts';
import type { StagedUploadRef, WritePayload } from '../sealed.ts';
import type { ShareLinks } from '../share-links.ts';
import type { Vault } from '../vault.ts';
import type { StagedUploadOffer } from './uploads.ts';

/**
 * How long a write held for someone to confirm may wait, in minutes, as the
 * server's admin sets it (D57); never past its permission's end.
 */
export const WRITE_REVIEW_MINUTES = { min: 10, max: 7 * 24 * 60, default: 24 * 60 } as const;
/** An unanswered request lapses after this long. */
export const REQUEST_DAYS = 7;
/** A one-time permission is used within this long. */
export const ONCE_DAYS = 7;
/** An own agent's read asked of its person first (D267) waits this long for them. */
export const EACH_TIME_ASK_MS = 24 * 60 * 60 * 1000;
/** Approved, it covers that read, its further pages and its records for this long (D267). */
export const EACH_TIME_MS = 60 * 60 * 1000;
/** The key of a read asked first (D267), kept apart from any other request for the same call. */
export const eachTimeKey = (callKey: string): string => `${callKey}#each_time`;
/** Without a choice by either side, access lasts this long. */
export const DEFAULT_DAYS = 30;
/** How many requests one person may have waiting across everyone. */
export const MAX_PENDING = 20;

/** A person on this server, as other people name them. */
export interface Person {
  id: Id<'user'>;
  email: string;
  username: string | null;
  name: string;
  /**
   * A guest the server added for an address someone's assistant asked, who
   * has no sign-in of their own yet: they were emailed and have no account
   * to answer in (D129). Left out for everyone else.
   */
  invited?: boolean | undefined;
}

/** Finds people on this server; the server implements it over its accounts. */
export interface People {
  /**
   * The person with exactly this email address or username (any case), or
   * else the one `askerId` gave this private nickname; null when none.
   */
  find(target: string, askerId?: Id<'user'>): Promise<Person | null>;
  get(id: Id<'user'>): Promise<Person | null>;
  /**
   * For an assistant's call naming an email address nobody here has: the
   * person to ask instead, when the server's `unknownEmail` hook makes one;
   * null, or left out, answers `target_not_found`.
   */
  unknownEmail?(target: string, askerId: Id<'user'>): Promise<Person | null>;
}

/** Who calls: a person and the assistant (OAuth client) acting for them. */
export interface Caller {
  userId: Id<'user'>;
  clientId: string;
  /** The assistant's key as its token carries it (D198), which opens locked accounts it has a copy for. */
  agentKey?: string | null | undefined;
}

export interface CallRequest {
  caller: Caller;
  /**
   * The owner's email address or username. Left out, the caller's own data:
   * the signed-in person, whatever name the assistant knows them by.
   */
  target?: string | undefined;
  capability: string;
  input: Record<string, unknown>;
  account?: string | undefined;
  /** One sentence for the owner; the capability's default otherwise. */
  purpose?: string | undefined;
  /** When the caller asks the access to end. */
  expiresAt?: Date | undefined;
  /** Follows that earlier request instead of asking again. */
  requestId?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** One of the owner's accounts as an assistant is told of it. */
export interface AccountName {
  id: Id<'connection'>;
  label: string;
}

/** What a person's settings on their own data (D187) kept from one of their own assistants. */
export interface OwnLeftOut {
  /** Their accounts Blocked for it that the call would have used. */
  blocked: AccountName[];
  /** The tool Blocked there, as the person's pages name it (D263), such as `Send email`. */
  tool?: string;
}

/** What a call came to. Refusals are thrown as `AccessError`. */
export type CallOutcome =
  | {
      status: 'succeeded';
      owner: Person;
      result: RunResult;
      permission: Permission | null;
      /** For a write on someone else's accounts, the write that ran. */
      action?: Action;
      /**
       * On one's own data, the accounts the person Blocked for this
       * assistant, which the read left out (D187).
       */
      leftOut?: AccountName[];
    }
  | {
      status: 'waiting';
      owner: Person;
      request: Permission;
      created: boolean;
      /** Approved, and the owner's device has not answered yet: this follows its ask (D19). */
      handle?: string;
      /**
       * It names its own time outside the search window the owner keeps
       * those accounts to (D249), so it waits for them, on their own data too.
       */
      outsideWindow?: boolean;
    }
  | {
      status: 'declined' | 'withdrawn' | 'expired';
      owner: Person;
      request: Permission;
      /** For a write: the write that was held. */
      action?: Action;
    }
  /** The read this request ran is no longer kept (D29); nothing new was read. */
  | { status: 'result_expired'; owner: Person; request: Permission }
  /** The request was approved, but nothing approves this call now (ended, used, or other inputs). */
  | { status: 'permission_inactive'; owner: Person; request: Permission; action?: Action }
  /**
   * A write waits for the owner to confirm it, or is running now. With
   * `action.holderCheck`, the holder confirms it first (Ask me).
   */
  | {
      status: 'pending_review' | 'running';
      owner: Person;
      request: Permission;
      action: Action;
      created: boolean;
    }
  /**
   * A read waits for someone to check what the assistant would get: the
   * holder (Ask me), or the owner where they approve each one.
   */
  | {
      status: 'pending_review';
      owner: Person;
      request: Permission;
      execution: KeptRef;
      created: boolean;
      checkedBy: 'holder' | 'owner';
    }
  /**
   * The holder blocked this assistant on the permission that covers the
   * call; the owner is not asked again. On one's own data, `own` names the
   * accounts they Blocked it on (D187), the reason `own_agent_blocked`.
   */
  | { status: 'assistant_blocked'; owner: Person; request: Permission; own?: OwnLeftOut }
  /** The holder or the owner did not confirm this read; the assistant does not get it. */
  | {
      status: 'rejected';
      owner: Person;
      request: Permission;
      execution: KeptRef;
      checkedBy: 'holder' | 'owner';
    }
  /** The owner refused this write, or it failed when it ran (`action.error` says why). */
  | { status: 'rejected' | 'failed'; owner: Person; request: Permission; action: Action }
  /**
   * This write went to the provider and whether the provider acted is not
   * known (D244): it is not sent again, and asking again gets this. Check the
   * provider (the calendar, the sent mail) before writing anything anew.
   */
  | { status: 'unknown'; owner: Person; request: Permission; action: Action }
  /**
   * A write carrying attachment metadata needs its file bytes uploaded first
   * (D271): the caller uploads each file to its short-lived upload URL with
   * its single-use token, then repeats the write with `attachment_ids`.
   */
  | { status: 'upload_required'; owner: Person; uploads: StagedUploadOffer[] };

export type Expiry = { mode: 'once' } | { mode: 'until'; until: Date } | { mode: 'forever' };

/** The owner's choices as the client API's approve route takes them, before they are checked. */
export interface ApprovalChoice {
  /** The accounts chosen, as connection IDs; null when none, or two ways at once, were named. */
  connectionIds: string[] | null;
  /** Inputs left for the requester to narrow later (`narrowable_params`): refused. */
  narrowableParams?: string[] | null | undefined;
  /** A window left for the requester (`data_window`): refused. */
  dataWindow?: unknown;
  /** The client API's `guardrails`: the one check, `before_release` or `before_mutation`. */
  guardrails?: Record<string, unknown> | null | undefined;
}

/** The owner's choices once checked (`Permissions.checkApproval`). */
export interface CheckedApproval {
  /** The accounts it covers, once each. */
  connectionIds: Id<'connection'>[];
  /** The owner checks each result first (a read's `before_release`). */
  checkEach: boolean;
  /** The owner confirms an exact write (its `before_mutation`). */
  confirmWrite: boolean;
}

export interface Decision {
  /** Left out: what the holder asked for, else 30 days. */
  expiry?: Expiry | undefined;
  /** The owner's accounts it covers; left out, every account that serves it. */
  connectionIds?: Id<'connection'>[] | undefined;
  /** Whether the holder may download the records' attachments; ignored where none can be. */
  attachmentDownloads?: boolean | undefined;
  /** The owner checks each result before release (`before_release`); reads only. */
  checkEach?: boolean | undefined;
  /**
   * Runs an exact write now, as the owner approves it (`execute_now`),
   * rather than on the assistant's next call; on one account only.
   */
  executeNow?: boolean | undefined;
  /**
   * The owner confirms an exact write before it runs (`before_mutation`);
   * a write to a recipient or a window is confirmed one by one anyway.
   */
  confirmWrite?: boolean | undefined;
  /**
   * How many days it lasts when no `expiry` is chosen (`validity_days`):
   * never longer than asked, and the holder's own end when they gave one.
   */
  validityDays?: number | undefined;
  /** The owner's choices for every account (`Capability.bindings`), such as which calendar. */
  bindings?: Record<string, unknown> | null | undefined;
  /** Choices for single accounts, by connection ID, each replacing `bindings` for it. */
  accountBindings?: Record<string, unknown> | null | undefined;
  /**
   * The parts of each record it shares, by the client API's `returned_fields` names
   * (`Kind.parts`), when the owner left some out; left out, every part.
   */
  returnedFields?: string[] | null | undefined;
  /** What the owner says with the answer, which both people see (`decision_note`). */
  note?: string | null | undefined;
}

/** A write as its owner or holder sees it. */
export interface WriteView {
  action: Action;
  /** `expired` for a hold that lapsed unconfirmed. */
  status: ActionStatus;
  /** What it would do or did: the input and account, while it is held. */
  input: Record<string, unknown> | null;
  account: string | null;
  /** Per-call bindings resolved for an own-agent write, when present. */
  bindings?: Record<string, unknown> | undefined;
  /** Destinations the authenticated call listed for a protected account. */
  destinations?: WritePayload['destinations'];
  /** Staged attachments bound to this write while it is held (D271). */
  uploads?: StagedUploadRef[] | undefined;
}

/** Optional account and sub-destination chosen when confirming a held own-agent write. */
export interface ConfirmChoice {
  account?: string | undefined;
  destination?: string | undefined;
}

/** A permission with the people on both sides, for lists. */
export interface PermissionView {
  permission: Permission;
  /** `expired` for a request that lapsed unanswered. */
  status: Permission['status'];
  owner: Person | null;
  holder: Person | null;
}

export interface PermissionsOptions {
  store: PermissionStore;
  /**
   * Writes a change to a permission and its audit event together
   * (`Storage.atomic`) over the same database as `store` and `actions`;
   * left out, they run one after another through the stores.
   */
  atomic?: Atomic;
  /** Writes held for the owner to confirm. */
  actions: ActionStore;
  /** Kept reads, which following a request returns and whose records open (D29). */
  executions?: ExecutionStore;
  /** Staged attachment uploads for write tools such as `send_email` (D271). */
  uploads?: AttachmentUploadStore;
  /** Optional external blob store for staged uploads (such as S3); defaults to DB chunks (D271). */
  blobs?: BlobStore;
  /** Seals a held write's input and a write's receipt. */
  vault: Vault;
  access: Access;
  connections: Connections;
  people: People;
  /** The owner's devices' asks, which a device's `request_id` follows (D19). */
  devices?: Devices;
  /**
   * Account keys a device gave under a permission (D202), deleted once it
   * ends (D203); the job's sweep deletes those of one that ran out.
   */
  keys?: Pick<KeyStore, 'forget'>;
  /** Share links, which a `target` can name as a saved link; left out, none can be. */
  links?: ShareLinks;
  /**
   * Whether the holder still lets this assistant in: false once they
   * disconnected it (`credential_inactive`). Every assistant is when
   * left out.
   */
  assistantActive?: (userId: Id<'user'>, clientId: string) => Promise<boolean>;
  /** How long a held write waits for its confirmation, in minutes; 24 hours when left out (D57). */
  writeReviewMinutes?: number;
  /** Tells the owner a new request waits for them. Failures are logged, never thrown. */
  notify?: (request: Permission, owner: Person, holder: Person) => Promise<void>;
  /** How long a call waits for the owner's answer; 60 seconds by default. */
  waitMs?: number;
  /**
   * Wakes a held call once what it waits on is decided (D135); left out, it
   * checks after 1, 2 and 4 seconds, then every 5, sleeping with `sleep`.
   */
  decisions?: Decisions;
  /** Asked before a call is held open; a refusal answers `waiting` at once. */
  mayHold?: MayHold;
  /**
   * Decides calls of tools set to Auto (D264); left out, a tool set to Auto
   * asks each time.
   */
  auto?: Auto;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** How long a download link works. */
export const DOWNLOAD_MS = 60 * 1000;

/** The largest attachment returned inline over MCP (`download_attachment`, D282). */
export const MAX_INLINE_DOWNLOAD_BYTES = 2 * 1024 * 1024;

/** How `get_attachment_download` ends. */
export type AttachmentOutcome =
  | {
      status: 'succeeded';
      owner: Person;
      capability: string;
      /** The read the record is in. */
      executionId: Id<'execution'>;
      file: { filename: string; mediaType: string; sizeBytes: number; sha256: string };
      /** For the download link; it works until `expiresAt`. */
      token: string;
      expiresAt: Date;
    }
  | { status: 'permission_inactive'; owner: Person; request: Permission }
  /** The holder blocked this assistant on the permission, or on their own accounts (D187). */
  | { status: 'assistant_blocked'; owner: Person; request: Permission; own?: OwnLeftOut }
  /**
   * The attachment waits for the holder (Ask me) or the owner to check it,
   * or they did not confirm it, as a read does; `execution` is the held
   * attachment, which the reviewer decides.
   */
  | Extract<CallOutcome, { status: 'pending_review' | 'rejected'; checkedBy: 'holder' | 'owner' }>;

/** The note on one's own assistant's request, approved at once. */
export const OWN_APPROVAL_NOTE = 'Approved automatically for your own agent';

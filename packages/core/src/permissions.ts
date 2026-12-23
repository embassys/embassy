/**
 * Who may use whose accounts: one person's assistant asking another person
 * (the owner) on the same server, the owner's approval, and every later call
 * matched to what was approved (`docs/permissions.md`), decided here before
 * any connector runs.
 *
 * - A call runs at once when a live permission from the owner to the caller
 *   covers it, and the caller's assistant is not set to Ask me or Blocked on it.
 * - Otherwise it joins the caller's waiting request for the same thing, or
 *   makes one and tells the owner, then waits briefly for the answer.
 * - The caller's own data works the same way, with the caller as owner and
 *   holder: their own assistant's request is approved at once
 *   (own-agent access, D42), unless they ended one for the same thing before or no
 *   account serves it.
 * - A capability's approval rule says what one approval covers (an exact
 *   search, a time range, recipients, an event range).
 * - A write on someone else's accounts (a message, an event) runs only once
 *   the owner confirms it: the first is held with the request and runs when
 *   they approve; each later one is held as an action review. The same write
 *   asked again is the same write, so it never runs twice.
 *
 * - A read is kept for 10 minutes (D29). Following its request returns the
 *   same read, read again by ID, without using the permission again; once
 *   it expired, the follow says so rather than reading anew. `details`
 *   opens one record of a kept read in full.
 *
 * Every call reads the permission rows; nothing is cached, so a revocation
 * stops the next call.
 *
 * `Permissions` is the one entry point; each part lives in `./permissions/`
 * with only the stores it needs:
 *
 * - `policy/`: pure decisions: what an approval rule covers (`rules.ts`, one
 *   `RuleEngine` per kind of rule), statuses, which permission a call runs
 *   under, the owner's choices (`terms.ts`);
 * - `broker.ts`: a call, decided and run, followed, or asked and waited for;
 * - `requests.ts`: a request's life, from asking to revoking;
 * - `writes.ts` and `write-reviews.ts`: writes held, confirmed and run;
 * - `kept-reads.ts` and `read-reviews.ts`: kept reads, opened records and
 *   reads held for someone to check;
 * - `downloads.ts`: attachments and their download links;
 * - `gate.ts`: whether the holder's assistant may still use a permission;
 * - `agent-access.ts`: each of your agents on your own data, per kind of data
 *   on each account, and on what others share, per person and kind (D187);
 * - `views.ts`: what either side lists.
 */
import type { Action, Execution, Permission, Id } from '@embassys/storage';
import type { PreviewResult, RunResult, WriteChoices } from './access.ts';
import { Broker } from './permissions/broker.ts';
import { Downloads } from './permissions/downloads.ts';
import { Gate, type Limit } from './permissions/gate.ts';
import { KeptReads, type KeptRead } from './permissions/kept-reads.ts';
import { AgentAccess } from './permissions/agent-access.ts';
import { ReadReviews } from './permissions/read-reviews.ts';
import { Requests } from './permissions/requests.ts';
import { clockOf } from './permissions/shared.ts';
import type {
  ApprovalChoice,
  AttachmentOutcome,
  CallOutcome,
  CallRequest,
  Caller,
  CheckedApproval,
  ConfirmChoice,
  Decision,
  Person,
  PermissionView,
  PermissionsOptions,
  WriteView,
} from './permissions/types.ts';
import { Views } from './permissions/views.ts';
import { Uploads, type CompletedUpload } from './permissions/uploads.ts';
import { WriteReviews } from './permissions/write-reviews.ts';
import { Writes } from './permissions/writes.ts';

export * from './permissions/types.ts';
export {
  MAX_OPEN_UPLOAD_BYTES_PER_USER,
  MAX_OPEN_UPLOADS_PER_USER,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_TTL_MS,
  type CompletedUpload,
  type RequestedUpload,
  type StagedUploadOffer,
} from './permissions/uploads.ts';
export { ownLimit, type AutoSource, type Limit } from './permissions/gate.ts';
export {
  Auto,
  AUTO_KINDS,
  AUTO_NOTES,
  AUTO_PER_HOUR,
  AUTO_SENDS_PER_HOUR,
  AUTO_THRESHOLDS,
  APPROVED_BEFORE_DAYS,
  autoOffered,
  JUDGE_TIMEOUT_MS,
  MAIL_READ_MS,
  ownWords,
  sendersOf,
  quotesMail,
  type AutoJudge,
  type AutoOptions,
  type AutoRequest,
  type JudgedCall,
  type Judgement,
} from './permissions/auto.ts';
export {
  before,
  BUILT_IN,
  defaultOf,
  DETAILS,
  stateOf,
  toolFor,
  toolsOf,
  type Tool,
} from './permissions/tools.ts';
export {
  callTerms,
  covers,
  requestInput,
  RULES,
  ruleEngine,
  type CallTerms,
  type RuleEngine,
} from './permissions/policy/rules.ts';
export {
  actionStatus,
  checkBindings,
  extendable,
  extendsOf,
  statusOf,
} from './permissions/policy/terms.ts';

type Signal = { signal?: AbortSignal | undefined; traceId?: string | undefined };

export class Permissions {
  private readonly broker: Broker;
  private readonly requests: Requests;
  private readonly writeReviews: WriteReviews;
  private readonly kept: KeptReads;
  private readonly downloads: Downloads;
  private readonly uploads: Uploads;
  private readonly readReviews: ReadReviews;
  private readonly gate: Gate;
  private readonly views: Views;
  private readonly agentAccess: AgentAccess;
  private readonly access: PermissionsOptions['access'];
  private readonly heldWrites: Writes;

  constructor(options: PermissionsOptions) {
    this.access = options.access;
    const clock = clockOf(options);
    const gate = new Gate(options, clock);
    const uploads = new Uploads(options, clock);
    this.uploads = uploads;
    const writes = new Writes(options, clock, gate, uploads);
    this.heldWrites = writes;
    const requests = new Requests(options, writes, clock);
    const writeReviews = new WriteReviews(options, gate, requests, writes, clock, uploads);
    const kept = new KeptReads(options, gate);
    const downloads = new Downloads(options, kept, clock);
    this.gate = gate;
    this.requests = requests;
    this.writeReviews = writeReviews;
    this.kept = kept;
    this.downloads = downloads;
    this.readReviews = new ReadReviews(
      options,
      gate,
      downloads,
      (userId, id) => writeReviews.review(userId, id),
      clock,
    );
    this.views = new Views(options, gate, clock);
    this.agentAccess = new AgentAccess(options, gate, clock);
    this.broker = new Broker(options, { gate, kept, requests, writes: writeReviews }, clock);
  }

  // A call (`./permissions/broker.ts`).

  /**
   * For the server's job: writes lost while running become `unknown`, and
   * unknown ones are asked of their providers where they can say (D244).
   */
  reconcileWrites(limit?: number): Promise<{ lapsed: number; resolved: number }> {
    return this.heldWrites.reconcile(limit);
  }

  /** Runs a call, or asks the owner and waits; see the module comment. */
  call(request: CallRequest): Promise<CallOutcome> {
    return this.broker.call(request);
  }

  /** Whether the caller's assistant may still hear how a read or write it started goes. */
  follows(caller: Caller, run: { read: Execution } | { write: Action }): Promise<boolean> {
    return this.gate.follows(caller, run);
  }

  // Kept reads, records and attachments (`./permissions/kept-reads.ts`, `./permissions/downloads.ts`).

  /** A kept read of the caller's assistant, checked before anything reads from it again. */
  keptRead(caller: Caller, executionId: Id<'execution'>): Promise<KeptRead> {
    return this.kept.keptRead(caller, executionId);
  }

  /** Opens one record of a read the caller's assistant got (`get_record_details`). */
  details(
    caller: Caller,
    executionId: Id<'execution'>,
    recordIndex: number,
    options: Signal = {},
  ): Promise<{ capability: string; outcome: CallOutcome }> {
    return this.kept.details(caller, executionId, recordIndex, options);
  }

  /** One attachment of a kept record and its download link (`get_attachment_download`). */
  attachment(
    caller: Caller,
    executionId: Id<'execution'>,
    recordIndex: number,
    attachmentIndex: number,
    options: Signal = {},
  ): Promise<AttachmentOutcome> {
    return this.downloads.attachment(caller, executionId, recordIndex, attachmentIndex, options);
  }

  /** The file a download link names, read again and checked. */
  download(
    executionId: Id<'execution'>,
    token: string,
    options: {
      signal?: AbortSignal | undefined;
      caller?: { userId: Id<'user'>; clientId: string } | undefined;
      maxBytes?: number | undefined;
    } = {},
  ): Promise<{
    filename: string;
    mimeType: string;
    content: Uint8Array<ArrayBuffer>;
    sha256: string;
  }> {
    return this.downloads.download(executionId, token, options);
  }

  // Held writes (`./permissions/write-reviews.ts`).

  /** A write held for this person to confirm, with what it would do. */
  review(
    userId: Id<'user'>,
    actionId: Id<'action'>,
  ): Promise<WriteView & { permission: Permission }> {
    return this.writeReviews.review(userId, actionId);
  }

  /** Selectable accounts/destinations for a held own-agent write, or null when fixed. */
  reviewChoices(
    userId: Id<'user'>,
    actionId: Id<'action'>,
    signal?: AbortSignal,
  ): Promise<WriteChoices | null> {
    return this.writeReviews.reviewChoices(userId, actionId, signal);
  }

  /** Confirms a held write: the holder's check passes it on, the owner's runs it. */
  confirm(userId: Id<'user'>, actionId: Id<'action'>, choice?: ConfirmChoice): Promise<Action> {
    return this.writeReviews.confirm(userId, actionId, choice);
  }

  /** Refuses a held write. */
  refuse(userId: Id<'user'>, actionId: Id<'action'>): Promise<Action> {
    return this.writeReviews.refuse(userId, actionId);
  }

  /** Completes one staged attachment upload using its short-lived sealed token (D271). */
  completeUpload(
    uploadId: Id<'upload'>,
    token: string,
    bytes: Uint8Array<ArrayBuffer>,
    caller?: { userId: Id<'user'>; clientId: string },
  ): Promise<CompletedUpload> {
    return this.uploads.complete(uploadId, token, bytes, caller);
  }

  /** One staged attachment on a write held for `userId` to confirm (D271). */
  reviewWriteAttachment(
    userId: Id<'user'>,
    actionId: Id<'action'>,
    index: number,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    return this.writeReviews.reviewAttachment(userId, actionId, index);
  }

  /** One staged attachment on the first write of a pending request, for its owner alone (D271). */
  requestWriteAttachment(
    ownerId: Id<'user'>,
    permissionId: Id<'permission'>,
    index: number,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    return this.writeReviews.requestAttachment(ownerId, permissionId, index);
  }

  /** Deletes expired external blobs from `BlobStore` before DB rows are swept (D271). */
  sweepUploads(now: Date, limit?: number): Promise<number> {
    return this.uploads.sweepExternalBlobs(now, limit);
  }

  /** The writes under a permission, with what each would do while it is held. */
  writes(userId: Id<'user'>, permissionId: Id<'permission'>): Promise<WriteView[]> {
    return this.writeReviews.writesOf(userId, permissionId);
  }

  /** Writes waiting for this person to confirm, oldest first. */
  reviews(userId: Id<'user'>): Promise<Action[]> {
    return this.writeReviews.reviews(userId);
  }

  // Held reads (`./permissions/read-reviews.ts`).

  /** Reads held for this person to check that are still kept, oldest first. */
  heldReads(reviewerId: Id<'user'>): Promise<Execution[]> {
    return this.readReviews.heldReads(reviewerId);
  }

  /** A read held for this person to check, with what the holder's assistant would get. */
  readReview(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
  ): Promise<{ execution: Execution; permission: Permission; result: RunResult }> {
    return this.readReviews.readReview(reviewerId, executionId);
  }

  /** The file of an attachment held for this person to check. */
  reviewAttachment(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    return this.readReviews.reviewAttachment(reviewerId, executionId);
  }

  /** Confirms or refuses a held read. */
  decideRead(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
    approve: boolean,
  ): Promise<Execution> {
    return this.readReviews.decideRead(reviewerId, executionId, approve);
  }

  // Requests (`./permissions/requests.ts`).

  /** What a pending request would read from one of its owner's accounts, for the owner alone. */
  preview(
    request: Permission,
    connectionId: Id<'connection'>,
    bindings?: Record<string, unknown> | null,
  ): Promise<PreviewResult> {
    return this.requests.preview(request, connectionId, bindings);
  }

  /** Checks the owner's choices for approving a request, as the client API's approve route takes them. */
  checkApproval(
    ownerId: Id<'user'>,
    request: Permission,
    choice: ApprovalChoice,
  ): Promise<CheckedApproval> {
    return this.requests.checkApproval(ownerId, request, choice);
  }

  /** Whether the owner can check each result of a read from these connectors' accounts first. */
  canCheckEach(capabilityId: string, connectorIds: string[]): boolean {
    return this.access.canCheckEach(capabilityId, connectorIds);
  }

  /** The owner approves a waiting request, choosing how long and which accounts. */
  approve(ownerId: Id<'user'>, id: Id<'permission'>, decision: Decision = {}): Promise<Permission> {
    return this.requests.approve(ownerId, id, decision);
  }

  /** Adds a newly connected account to the owner's live own permissions it can serve. */
  joinOwn(ownerId: Id<'user'>, connectionId: Id<'connection'>): Promise<string[]> {
    return this.requests.joinOwn(ownerId, connectionId);
  }

  /** The holder asks for a live permission for longer. */
  extend(holderId: Id<'user'>, id: Id<'permission'>, until: Date): Promise<Permission> {
    return this.requests.extend(holderId, id, until);
  }

  /** The holder's waiting requests for longer, by the permission each extends. */
  extensions(holderId: Id<'user'>): Promise<Map<string, string>> {
    return this.requests.extensions(holderId);
  }

  /** The owner declines a waiting request. */
  deny(ownerId: Id<'user'>, id: Id<'permission'>, note?: string | null): Promise<Permission> {
    return this.requests.deny(ownerId, id, note);
  }

  /** The holder withdraws a waiting request. */
  withdraw(holderId: Id<'user'>, id: Id<'permission'>): Promise<Permission> {
    return this.requests.withdraw(holderId, id);
  }

  /** Ends a live permission the person gave or holds. */
  revoke(userId: Id<'user'>, id: Id<'permission'>, reason?: string | null): Promise<Permission> {
    return this.requests.revoke(userId, id, reason);
  }

  /** Ends now a live permission the owner gave someone else, telling nobody (D141). */
  endQuietly(ownerId: Id<'user'>, id: Id<'permission'>): Promise<Permission> {
    return this.requests.endQuietly(ownerId, id);
  }

  /** A permission no longer covers these accounts: what waits for a check on them expires. */
  dropped(before: Permission, removed: Id<'connection'>[]): Promise<void> {
    return this.requests.dropped(before, removed);
  }

  // Lists (`./permissions/views.ts`).

  /** A person on this server by their ID, or null. */
  person(id: Id<'user'>): Promise<Person | null> {
    return this.views.person(id);
  }

  /** One request or permission the person is a party to. */
  get(userId: Id<'user'>, id: Id<'permission'>): Promise<PermissionView | null> {
    return this.views.get(userId, id);
  }

  /** How a permission stands for one of its holder's assistants. */
  forAssistant(
    permission: Permission,
    caller: { userId: Id<'user'>; clientId: string | null },
  ): Promise<{ usable: boolean; state: 'allowed' | 'ask' | 'blocked' }> {
    return this.views.forAssistant(permission, caller);
  }

  /**
   * Each of these of the holder's assistants' limit on a permission they
   * hold, from their settings (D187): per account on their own data, per
   * person and kind of data on someone else's. One left out of the map is
   * Allowed.
   */
  limitsOn(permission: Permission, clientIds: string[]): Promise<Map<string, Limit>> {
    return this.agentAccess.limitsOn(permission, clientIds);
  }

  /** Carries the settings stored on each permission before D187 over to the new ones; how many. */
  carryLimits(): Promise<number> {
    return this.agentAccess.carry();
  }

  /**
   * Carries the settings per kind of data and account (D187), the D150
   * switch and own permissions a person ended over to tool settings (D263);
   * how many it wrote. Never changes a setting already there.
   */
  carryTools(): Promise<number> {
    return this.agentAccess.carryTools();
  }

  /**
   * Keeps the reads on these people's accounts Allowed where nothing is set,
   * as they were before Ask each time became every tool's default (D289);
   * how many reads it found. Never changes a setting already there.
   */
  keepReads(userIds: readonly Id<'user'>[]): Promise<number> {
    return this.agentAccess.keepReads(userIds);
  }

  /** Whether a request or a held read or write of the person's still waits for a decision. */
  undecided(userId: Id<'user'>, id: Id<'permission' | 'action' | 'execution'>): Promise<boolean> {
    return this.views.undecided(userId, id);
  }

  /** What the person gave and what they hold, newest first. */
  list(userId: Id<'user'>): Promise<{ given: PermissionView[]; received: PermissionView[] }> {
    return this.views.list(userId);
  }
}

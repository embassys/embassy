/** Requests from one person to use another's accounts, and the permissions they become. */
import type { Id } from './ids.ts';
import type { PermissionTerms } from './terms.ts';

/**
 * A request from one person (the holder) to use another person's (the
 * owner's) accounts for one capability, and the permission it becomes: one row
 * with one ID from asking to the end, as the client API shows it.
 */
export type PermissionStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'withdrawn'
  | 'revoked'
  /** A request nobody answered in time. */
  | 'expired';

export interface Permission {
  id: Id<'permission'>;
  ownerId: Id<'user'>;
  holderId: Id<'user'>;
  capability: string;
  /**
   * What was asked, in canonical form: `{ inputs }` for an exact rule, or
   * `{ scope }` for a scoped one (a range, recipients), and what the owner
   * chose on approving. Never widened. Parsed as the row is read (`./terms.ts`).
   */
  terms: PermissionTerms;
  /** The same for every request for the same thing, so a second ask joins the first. */
  termsKey: string;
  /** One sentence the owner reads. */
  purpose: string;
  /** The OAuth client ID of the assistant that asked; information only. */
  requestedBy: string | null;
  /**
   * A `pending` row whose `requestExpiresAt` has passed is a lapsed request:
   * readers treat it as `expired`, and the next request for the same thing
   * stores that.
   */
  status: PermissionStatus;
  requestExpiresAt: Date;
  /** When the holder asked the access to end, if they did. */
  askedUntil: Date | null;
  /** Set on approval: one use only. */
  once: boolean;
  /** Set on approval: when the access ends; null for no end. */
  validUntil: Date | null;
  /** Set on approval: the owner's accounts it covers. */
  connectionIds: Id<'connection'>[];
  uses: number;
  lastUsedAt: Date | null;
  createdAt: Date;
  decidedAt: Date | null;
  /** What the owner said when they approved or denied it (the client API's `decision_note`). */
  decisionNote: string | null;
  /**
   * When it was withdrawn or revoked, and by whom (a user ID); no one when
   * the server ended it, as when the owner removed its last account.
   */
  endedAt: Date | null;
  endedBy: Id<'user'> | null;
  /**
   * Why it was revoked (the client API's `revoke_reason`): the words of whoever ended
   * it, `extended` when a longer one replaced it, `account_removed` when its
   * last account was removed.
   */
  revokeReason: string | null;
}

export interface NewPermissionRequest {
  ownerId: Id<'user'>;
  holderId: Id<'user'>;
  capability: string;
  terms: PermissionTerms;
  termsKey: string;
  purpose: string;
  requestedBy: string | null;
  requestExpiresAt: Date;
  askedUntil: Date | null;
}

export interface PermissionDecision {
  once: boolean;
  validUntil: Date | null;
  connectionIds: Id<'connection'>[];
  /** The terms with the owner's own choices added (`attachment_downloads`); left out, as asked. */
  terms?: PermissionTerms;
  /** The owner's note on approving; none when left out. */
  decisionNote?: string | null;
}

/**
 * How one of the holder's assistants may use one permission: Allowed (the
 * default), Ask me (the holder confirms each use first) or Blocked; for a
 * tool (D263), also Auto (D264): the server approves a use it judges
 * low-risk and asks the holder about the rest.
 */
export type AssistantState = 'allowed' | 'auto' | 'ask' | 'blocked';

/**
 * What Auto (D264) decided for one use of a tool set to it: approved by the
 * server, or held for the person, with the server's own words for why.
 */
export interface AutoDecision {
  /** The tool's ID (`Tool.id`): a capability's, with `:details` for a detailed read. */
  tool: string;
  /** Why, in the server's words: "Busy times only", "The recipient is new". */
  note: string;
  approved: boolean;
  /**
   * The judge's answer, as it gave it, where the judge was asked (D268):
   * kept with the decision so the thresholds can be tuned. Numbers only.
   */
  scores?: AutoScores;
}

/** The judge's four answers for one call (D264, D268); null where it gave no number. */
export interface AutoScores {
  /** That the call fits the reason. */
  fits: number | null;
  /** That its content holds sensitive data. */
  sensitive: number | null;
  /** That its text carries instructions aimed at an AI. */
  injected: number | null;
  /** How risky it is (`low`, `medium`, `high`, or `unknown`), and how sure the judge is. */
  risk: { level: string; confidence: number | null };
}

/** The holder's exception for one assistant on one permission. */
export interface AssistantLimit {
  permissionId: Id<'permission'>;
  /** The assistant's OAuth client ID. */
  clientId: string;
  state: AssistantState;
  /** For `allowed`: the only accounts it may use; null for all, including one connected later. */
  connectionIds: Id<'connection'>[] | null;
  updatedAt: Date;
}

/**
 * Which of one of a person's own assistants' uses of their own data may
 * touch one kind of data on one of their accounts (D187): Ask me or Blocked.
 * Allowed, the default, has no row.
 */
export interface OwnAccess {
  userId: Id<'user'>;
  /** The assistant's OAuth client ID. */
  clientId: string;
  connectionId: Id<'connection'>;
  /** The kind of data on that account (`ConnectionProduct.kind`). */
  kind: string;
  state: Exclude<AssistantState, 'allowed'>;
  updatedAt: Date;
}

/** Names one assistant's setting on one kind of data on one account. */
export interface OwnAccessKey {
  userId: Id<'user'>;
  clientId: string;
  connectionId: Id<'connection'>;
  kind: string;
}

/**
 * Which of one of a person's assistants' uses of what one other person
 * shares with them of one kind of data may go ahead (D187): Ask me or
 * Blocked, on every permission that person gives them of that kind, now or
 * later. Allowed, the default, has no row.
 */
export interface SharedAccess {
  /** The holder: the assistant's person. */
  userId: Id<'user'>;
  clientId: string;
  /** The person who shares. */
  ownerId: Id<'user'>;
  kind: string;
  state: Exclude<AssistantState, 'allowed'>;
  updatedAt: Date;
}

/** Names one assistant's setting on what one person shares of one kind of data. */
export interface SharedAccessKey {
  userId: Id<'user'>;
  clientId: string;
  ownerId: Id<'user'>;
  kind: string;
}

/**
 * A person's setting for one tool on one of their accounts (D263): for all
 * their agents (`clientId` null), set on the connector's page, or one
 * agent's own, set on that agent's page, over it. No row for all agents
 * means the built-in default (Allowed for a read, Ask each time for a
 * write); none for one agent means it follows the setting for all.
 */
export interface ToolSetting {
  userId: Id<'user'>;
  /** The agent's OAuth client ID; null for all the person's agents. */
  clientId: string | null;
  connectionId: Id<'connection'>;
  /** A capability's ID, with `:details` for its detailed read (`Capability.detail`). */
  tool: string;
  state: AssistantState;
  updatedAt: Date;
}

/** Names one tool setting: for all of a person's agents (`clientId` null), or one. */
export type ToolSettingKey = Pick<ToolSetting, 'userId' | 'clientId' | 'connectionId' | 'tool'>;

export interface PermissionStore {
  /**
   * The holder's waiting request for the same thing (`termsKey`), or a new one.
   * A lapsed request does not count; asking again makes a new one.
   */
  request(
    input: NewPermissionRequest,
    now: Date,
  ): Promise<{ permission: Permission; created: boolean }>;
  /** One request or permission, or only when `party` is its owner or holder. */
  get(id: Id<'permission'>, party?: Id<'user'>): Promise<Permission | null>;
  /** Approved permissions from owner to holder for a capability that have not ended at `now`, oldest first. */
  live(
    query: { ownerId: Id<'user'>; holderId: Id<'user'>; capability: string },
    now: Date,
  ): Promise<Permission[]>;
  /**
   * The owner's approvals, at or after `since`, of the holder's requests for
   * the same thing (`termsKey`) from one assistant (`requestedBy`), newest
   * first: ended by time or not, but none revoked.
   */
  approvedSince(
    query: {
      ownerId: Id<'user'>;
      holderId: Id<'user'>;
      capability: string;
      termsKey: string;
      requestedBy: string;
    },
    since: Date,
  ): Promise<Permission[]>;
  /** How many of the holder's requests wait, unlapsed, at `now`, across every owner. */
  pendingCount(holderId: Id<'user'>, now: Date): Promise<number>;
  /** Every row the person owns or holds, newest first. */
  list(query: { ownerId: Id<'user'> } | { holderId: Id<'user'> }): Promise<Permission[]>;
  /** Approves a waiting, unlapsed request of this owner's; null when it is not one. */
  approve(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    decision: PermissionDecision,
    now: Date,
  ): Promise<Permission | null>;
  /** Denies a waiting request of this owner's, with their note if any; null when it is not one. */
  deny(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    now: Date,
    note?: string | null,
  ): Promise<Permission | null>;
  /**
   * Ends the owner's waiting requests, or only those from `holderId`, as
   * lapsed (`expired`, lapsing at `now`), for an owner who asked not to be
   * asked (D129); the ones it ended.
   */
  lapse(
    query: { ownerId: Id<'user'>; holderId?: Id<'user'> | undefined },
    now: Date,
  ): Promise<Permission[]>;
  /** The holder takes back a waiting request; null when it is not one. */
  withdraw(id: Id<'permission'>, holderId: Id<'user'>, now: Date): Promise<Permission | null>;
  /**
   * Ends an approved permission, with the reason if any; either party may.
   * Null when it is not a live one of theirs.
   */
  revoke(
    id: Id<'permission'>,
    userId: Id<'user'>,
    now: Date,
    reason?: string | null,
  ): Promise<Permission | null>;
  /**
   * Counts one use while the permission is live and, for a one-time
   * permission, unused; null otherwise. Concurrent uses of a one-time
   * permission cannot both succeed.
   */
  use(id: Id<'permission'>, now: Date): Promise<Permission | null>;
  /**
   * Takes a connection off the owner's live permissions for these
   * capabilities: one that also covers other accounts keeps them, and one
   * whose only account it was is revoked by the server (no `endedBy`), with
   * `account_removed` as its reason.
   */
  dropConnection(
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    capabilities: string[],
    now: Date,
  ): Promise<{ narrowed: Id<'permission'>[]; revoked: Id<'permission'>[] }>;
  /**
   * Sets the accounts one of the owner's live permissions covers, replacing
   * the ones it had; null when it is not a live permission of theirs.
   */
  setConnections(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    connectionIds: Id<'connection'>[],
    now: Date,
  ): Promise<Permission | null>;
  /**
   * Moves one of the owner's live permissions' end earlier, to `validUntil`,
   * which is after `now` and before its current end; null when it is not a
   * live permission of theirs or the end would not be sooner.
   */
  endSooner(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    validUntil: Date,
    now: Date,
  ): Promise<Permission | null>;
  /**
   * The owner checks each result of one of their live permissions from now
   * on (`terms.before_release`); null when it is not a live permission of
   * theirs or they check each one already.
   */
  checkEach(id: Id<'permission'>, ownerId: Id<'user'>, now: Date): Promise<Permission | null>;
  /**
   * One of the owner's live permissions shares only these parts from now on
   * (`terms.returned_fields`); null when it is not a live permission of theirs.
   * The caller checks they are fewer.
   */
  shareFewer(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    returnedFields: string[],
    now: Date,
  ): Promise<Permission | null>;
  /**
   * Sets one assistant on one permission. Plain `allowed` (no accounts)
   * removes its row, since that is the default. With `holderId`, only on a
   * permission they hold; false when it is not one.
   */
  setAssistant(
    permissionId: Id<'permission'>,
    clientId: string,
    state: AssistantState,
    connectionIds: Id<'connection'>[] | null,
    now: Date,
    holderId?: Id<'user'>,
  ): Promise<boolean>;
  /** The exceptions stored for these permissions, or only those `holderId` holds. */
  assistants(permissionIds: Id<'permission'>[], holderId?: Id<'user'>): Promise<AssistantLimit[]>;
  /** A person's settings for their own assistants on their own data, or only one assistant's (D187). */
  ownAccess(userId: Id<'user'>, clientId?: string): Promise<OwnAccess[]>;
  /** Sets one; `allowed` removes its row, since that is the default. */
  setOwnAccess(key: OwnAccessKey, state: AssistantState, now: Date): Promise<void>;
  /**
   * A person's settings for their assistants on what each other person
   * shares with them, per kind of data, or only one assistant's (D187).
   */
  sharedAccess(userId: Id<'user'>, clientId?: string): Promise<SharedAccess[]>;
  /** Sets one; `allowed` removes its row, since that is the default. */
  setSharedAccess(key: SharedAccessKey, state: AssistantState, now: Date): Promise<void>;
  /**
   * A person's tool settings (D263): for all their agents, and every agent's
   * own; with `clientId`, those for all and that agent's only.
   */
  toolSettings(userId: Id<'user'>, clientId?: string): Promise<ToolSetting[]>;
  /** Sets one tool setting; null removes it, back to the default. */
  setToolSetting(key: ToolSettingKey, state: AssistantState | null, now: Date): Promise<void>;
  /**
   * What carrying the settings from before D263 over reads, across the
   * server: every agent's setting per kind of data on an account
   * (`ownAccess`), the people who asked their agents to wait for them
   * (`require_own_agent_approval`), and everyone's own permissions.
   */
  toolsToCarry(): Promise<{
    own: OwnAccess[];
    asking: Id<'user'>[];
    ownPermissions: Permission[];
  }>;
  /**
   * Adds these tool settings where none is set yet, keeping any already
   * there, all together: what was set before D263, carried over.
   */
  carryTools(rows: (ToolSettingKey & { state: AssistantState })[], now: Date): Promise<void>;
  /**
   * The per-permission exceptions not yet carried over to `ownAccess` or
   * `sharedAccess` (D187), each with its permission. The rows stay, so a
   * server rolled back to a release before D187 still applies them.
   */
  limitsToCarry(): Promise<{ permission: Permission; limit: AssistantLimit }[]>;
  /**
   * Adds these settings, keeping the more restrictive where one is set
   * already (Blocked over Ask me), and marks these per-permission exceptions
   * carried, all together.
   */
  carryLimits(
    rows: {
      own: (OwnAccessKey & { state: Exclude<AssistantState, 'allowed'> })[];
      shared: (SharedAccessKey & { state: Exclude<AssistantState, 'allowed'> })[];
    },
    carried: { permissionId: Id<'permission'>; clientId: string }[],
    now: Date,
  ): Promise<void>;
  /** Adds a connection to one of the owner's live permissions; null when it is not one. */
  addConnection(
    id: Id<'permission'>,
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    now: Date,
  ): Promise<Permission | null>;
}

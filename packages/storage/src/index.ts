/**
 * Where a server keeps its state, as interfaces.
 *
 * Core, auth and the server depend only on `Storage`. Each backend is one
 * package implementing it: `@embassys/storage-postgres` (Postgres, for most
 * providers) and `@embassys/storage-d1` (Cloudflare D1). The adapter for a
 * provider picks the backend and hands the result to `createEmbassy`.
 *
 * A backend keeps Better Auth's tables and the server's own tables in the same
 * database, deletes an owner's connections, attempts, access log and the
 * permissions, reads and writes they own or hold when Better Auth deletes the
 * owner, and clears `invitedBy` on their invites.
 *
 * The stores are in one file each, by domain; this file puts them together.
 *
 * No operation needs an interactive transaction, so backends without them
 * (D1) can implement every one. Most are one statement. The others run a few
 * in turn, and none leaves rows inconsistent when a later one fails: they
 * first clear what expired (`connections.addAttempt`, `nonces.remember`,
 * `reservedUsernames.reserve`, `invites.add`, `deviceAsks.add`,
 * `permissions.request`, `actions.hold`, `executions.create`) or forget a
 * phone another account had (`pushDevices.save`); read back the row a
 * conflict kept (`permissions.request`, `actions.hold`, `executions.create`,
 * `shareLinks.save`); read before a conditional change
 * (`executions.expireHeld`); or run a second conditional statement when the
 * first changed nothing (`executions.decide`, `mcpSubscriptions.observe`).
 * Two change rows in two statements that run as one (`atomic`, below):
 * `permissions.dropConnection` narrows permissions and revokes those left
 * with only that account, and `mcpSubscriptions.stop` stops one and ends its
 * unsent events.
 *
 * `atomic` runs a few writes so that all stand or none does (`./atomic.ts`):
 * one transaction on Postgres, one batch on D1. A permission's change and the
 * audit event that records it are written so.
 */
import type { Id } from './ids.ts';

export { idOf, idSchema, isId, parseId, type Id, type IdKind } from './ids.ts';
export type {
  Connection,
  ConnectionSecrets,
  ConnectionStatus,
  AccountKey,
  SaveConnection,
  TokenUpdate,
  ConnectionAttempt,
  ConnectionStore,
  ProductStatus,
  ProductChange,
  ProductWindow,
  ConnectionProduct,
  ProductKey,
} from './connections.ts';
export { productWindow } from './connections.ts';
export type {
  AccessLogEntry,
  AccessAction,
  AccessLogRecord,
  AccessLogFilter,
  AccessUse,
  AccessLogStore,
} from './access-log.ts';
export type {
  PermissionStatus,
  Permission,
  NewPermissionRequest,
  PermissionDecision,
  AssistantState,
  AutoDecision,
  AutoScores,
  AssistantLimit,
  OwnAccess,
  OwnAccessKey,
  PermissionStore,
  SharedAccess,
  SharedAccessKey,
  ToolSetting,
  ToolSettingKey,
} from './permissions.ts';
export type { ShareLink, NewShareLink, SavedShareLink, ShareLinkStore } from './share-links.ts';
export {
  PERMISSION_TERMS_VERSION,
  bindingsSchema,
  checkPermissionTerms,
  parsePermissionTerms,
  permissionTermsV1,
  scopeSchema,
  type PermissionScope,
  type PermissionTerms,
} from './terms.ts';
export type {
  ExecutionEffect,
  ExecutionStatus,
  ActionStatus,
  Action,
  NewAction,
  ActionStore,
  KeptPart,
  Kept,
  HeldUse,
  Execution,
  ExecutionReview,
  HeldAttachment,
  NewExecution,
  ExecutionStore,
} from './executions.ts';
export type {
  AuditActorType,
  NewAuditEvent,
  AuditEvent,
  AuditFilter,
  AuditStore,
} from './audit.ts';
export type { NonceStore, SettingsStore, RateBucket, RateCount, RateLimitStore } from './server.ts';
export type { ContactBlock, ContactPreference, ContactPreferenceStore } from './contact.ts';
export type { Blocked, BlockParty, BlockStore } from './blocks.ts';
export type {
  AccountRecord,
  Approval,
  AccountStore,
  Consent,
  RegisteredClient,
  Role,
  Invite,
  NewInvite,
  InviteStore,
  ReservedUsernameStore,
  Nickname,
  NicknameStore,
} from './accounts.ts';
export type {
  AccountCopy,
  AccountHandoff,
  ApprovalSignature,
  HeldKey,
  AccountLock,
  DeviceJoin,
  SignInAsk,
  DeviceKind,
  DeviceKey,
  KeyStore,
  NewDeviceKey,
  RootRotation,
  RootKey,
} from './keys.ts';
export type {
  AgentKey,
  AgentKeyStore,
  AssistantCredential,
  AssistantCredentialStore,
  RemoteAssistant,
  RemoteAssistantStore,
} from './assistants.ts';
export type {
  PushGroup,
  PushDevice,
  PushDeviceInput,
  PushDeviceStore,
  DeviceAsk,
  NewDeviceAsk,
  DeviceAskStore,
} from './devices.ts';
export type {
  NotificationKind,
  Notification,
  NewNotification,
  NotificationStore,
  PushDelivery,
  PushDeliveryStore,
} from './notifications.ts';
export type {
  McpEventName,
  McpResourceId,
  McpSubscription,
  McpSubscriptionStore,
  McpDelivery,
  McpDeliveryStore,
} from './mcp-events.ts';
export type {
  AgentQuestion,
  AgentQuestionStore,
  NewQuestion,
  QuestionAnswer,
  QuestionQuery,
  QuestionStatus,
  StoredQuestionStatus,
} from './questions.ts';
export { questionStatus } from './questions.ts';
export type { SweepReport, CleanupStore } from './cleanup.ts';
export type { PeerKey, PeerKeyStore } from './peer-keys.ts';
export { AGENT_KEY_IDLE_DAYS } from './cleanup.ts';
export { RUNNING_LAPSE_MS, UNKNOWN_KEEP_MS } from './executions.ts';
export type { EventOutboxStore, OutboxEntry, OutboxRow } from './outbox.ts';
export type { Cache } from './cache.ts';
export { memoryBlobStore, type BlobStore } from './blobs.ts';
export type {
  AttachmentUpload,
  AttachmentUploadStatus,
  AttachmentUploadStore,
  NewAttachmentUpload,
} from './uploads.ts';
export type { SystemStorage } from './system.ts';
export {
  scopedStorage,
  type ScopedAccessLog,
  type ScopedActions,
  type ScopedAssistantCredentials,
  type ScopedConnections,
  type ScopedDeviceAsks,
  type ScopedExecutions,
  type ScopedNicknames,
  type ScopedPermissions,
  type ScopedPushDevices,
  type ScopedShareLinks,
  type ScopedStorage,
  type Side,
} from './scoped.ts';
export type { Atomic, AtomicResults, AtomicWriteName, AtomicWrites, Write } from './atomic.ts';
export { memoryCache } from './cache.ts';

import type { AccountStore } from './accounts.ts';
import type { Atomic } from './atomic.ts';
import type { ScopedStorage } from './scoped.ts';
import { scopedStorage } from './scoped.ts';
import type { SystemStorage } from './system.ts';

declare const authDatabase: unique symbol;

/**
 * Better Auth's `database` option for the same database, which only
 * `@embassys/auth` opens (D118): opaque everywhere else.
 */
export type AuthDatabase = { readonly [authDatabase]: true };

export interface Storage extends Atomic {
  /** Better Auth's `database` option for the same database, for `@embassys/auth` alone. */
  readonly auth: AuthDatabase;
  /** The people on the server, over Better Auth's own tables (D118). */
  readonly accounts: AccountStore;
  /** Every store, for work across people: jobs, queues, federation, the core (D116). */
  readonly system: SystemStorage;
  /**
   * One person's view: only the rows they own or hold, each query naming
   * them (D116). For route modules acting for the signed-in person.
   */
  as(userId: Id<'user'>): ScopedStorage;
}

/** A `Storage` from its parts, with `as` over `system`. */
export function storageOf(parts: Omit<Storage, 'as'>): Storage {
  return { ...parts, as: (userId) => scopedStorage(parts.system, userId) };
}

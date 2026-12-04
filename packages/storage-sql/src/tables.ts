/**
 * The tables the shared implementation reads and writes, declared with
 * Drizzle's Postgres builder: `SqlSchema`, against which every query in
 * `storage.ts` is type-checked (D128). Only their types are used; nothing
 * imports this file at run time. It is not a schema: each backend's own
 * (`packages/storage-d1/src/schema`, `packages/storage-postgres/src/schema`)
 * holds the tables, keys, indexes and defaults its migrations make, and
 * `sqlSchema` (`./database.ts`) checks it against these column for column.
 *
 * Each column has its SQL name, whether it may be null, whether an insert may
 * leave it out (a default here only where both backends have one) and the
 * type the shared code reads, which may narrow the backends' (an ID's kind,
 * a status's values). Lists are `text[]` on Postgres and JSON text on D1.
 */
import {
  idOf,
  type AccessAction,
  type Approval,
  type AssistantState,
  type AttachmentUploadStatus,
  type AuditActorType,
  type AutoScores,
  type ConnectionStatus,
  type ExecutionEffect,
  type ExecutionStatus,
  type Id,
  type IdKind,
  type McpEventName,
  type McpResourceId,
  type NotificationKind,
  type PermissionStatus,
  type ProductStatus,
  type PushDevice,
  type PushGroup,
  type Role,
  type ShareLink,
  type StoredQuestionStatus,
} from '@embassys/storage';
import { bigint, boolean, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { uuidv7 } from './ids.ts';

const time = <N extends string>(name: N) => timestamp(name, { withTimezone: true });
/** A row's ID of this kind, which the server makes (UUIDv7, D92). */
const id = <K extends IdKind>(kind: K) =>
  text('id')
    .$type<Id<K>>()
    .primaryKey()
    .$defaultFn(() => idOf(kind, uuidv7()));
/** An ID of a row of this kind. */
const ref = <K extends IdKind, N extends string>(_kind: K, name: N) => text(name).$type<Id<K>>();
/** A JSON object column: `jsonb` on Postgres, JSON text on D1. */
const object = <N extends string>(name: N) => jsonb(name).$type<Record<string, unknown>>();
/** A list of text: `text[]` on Postgres, JSON text on D1. */
const list = <N extends string>(name: N) => text(name).array();
/** A list of IDs of this kind. */
const refs = <K extends IdKind, N extends string>(_kind: K, name: N) => list(name).$type<Id<K>[]>();
/** One of Better Auth's JSON columns, which the shared code does not read. */
const opaque = <N extends string>(name: N) => jsonb(name);
const timestamps = {
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
};

export const connections = pgTable('connections', {
  id: id('connection'),
  ownerId: ref('user', 'owner_id').notNull(),
  connector: text('connector').notNull(),
  subject: text('subject').notNull(),
  label: text('label').notNull(),
  scopes: list('scopes').notNull().default([]),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token'),
  expiresAt: time('expires_at'),
  status: text('status').$type<ConnectionStatus>().notNull().default('active'),
  /** Who holds the refresh lease (D246), and until when; both null when nobody does. */
  refreshHolder: text('refresh_holder'),
  refreshUntil: time('refresh_until'),
  ...timestamps,
});

export const connectionProducts = pgTable('connection_products', {
  connectionId: ref('connection', 'connection_id').notNull(),
  kind: text('kind').notNull(),
  status: text('status').$type<ProductStatus>().notNull().default('connected'),
  visibleOnProfile: boolean('visible_on_profile').notNull().default(false),
  /** The time its searches keep to (D249), read through `productWindow`. */
  searchWindow: object('search_window'),
  createdAt: time('created_at').notNull().defaultNow(),
  disconnectedAt: time('disconnected_at'),
});

export const connectionAttempts = pgTable('connection_attempts', {
  state: text('state').primaryKey(),
  ownerId: ref('user', 'owner_id').notNull(),
  connector: text('connector').notNull(),
  codeVerifier: text('code_verifier').notNull(),
  kind: text('kind'),
  returnTo: text('return_to'),
  expiresAt: time('expires_at').notNull(),
});

export const accessLog = pgTable('access_log', {
  id: id('accessLogEntry'),
  at: time('at').notNull().defaultNow(),
  ownerId: ref('user', 'owner_id').notNull(),
  actor: text('actor').notNull(),
  capability: text('capability').notNull(),
  connectionId: ref('connection', 'connection_id'),
  requesterId: ref('user', 'requester_id'),
  permissionId: ref('permission', 'permission_id'),
  outcome: text('outcome').notNull(),
  records: integer('records'),
  template: text('template'),
  bytes: integer('bytes').notNull().default(0),
  latencyMs: integer('latency_ms'),
  traceId: text('trace_id'),
  action: text('action').$type<AccessAction>(),
  fields: list('fields'),
  shareLinkId: ref('shareLink', 'share_link_id'),
  auto: jsonb('auto').$type<{ tool: string; note: string; scores?: AutoScores }>(),
});

export const permissions = pgTable('permissions', {
  id: id('permission'),
  ownerId: ref('user', 'owner_id').notNull(),
  holderId: ref('user', 'holder_id').notNull(),
  capability: text('capability').notNull(),
  terms: object('terms').notNull(),
  termsKey: text('terms_key').notNull(),
  purpose: text('purpose').notNull(),
  requestedBy: text('requested_by'),
  status: text('status').$type<PermissionStatus>().notNull().default('pending'),
  requestExpiresAt: time('request_expires_at').notNull(),
  askedUntil: time('asked_until'),
  once: boolean('once').notNull().default(false),
  validUntil: time('valid_until'),
  connectionIds: refs('connection', 'connection_ids').notNull().default([]),
  uses: integer('uses').notNull().default(0),
  lastUsedAt: time('last_used_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  decidedAt: time('decided_at'),
  decisionNote: text('decision_note'),
  endedAt: time('ended_at'),
  endedBy: ref('user', 'ended_by'),
  revokeReason: text('revoke_reason'),
});

export const permissionAssistants = pgTable('permission_assistants', {
  permissionId: ref('permission', 'permission_id').notNull(),
  clientId: text('client_id').notNull(),
  state: text('state').$type<AssistantState>().notNull(),
  connectionIds: refs('connection', 'connection_ids'),
  updatedAt: time('updated_at').notNull(),
  carriedAt: time('carried_at'),
});

export const ownAccess = pgTable('own_access', {
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  connectionId: ref('connection', 'connection_id').notNull(),
  kind: text('kind').notNull(),
  state: text('state').$type<Exclude<AssistantState, 'allowed'>>().notNull(),
  updatedAt: time('updated_at').notNull(),
});

export const toolDefaults = pgTable('tool_defaults', {
  userId: ref('user', 'user_id').notNull(),
  connectionId: ref('connection', 'connection_id').notNull(),
  tool: text('tool').notNull(),
  state: text('state').$type<AssistantState>().notNull(),
  updatedAt: time('updated_at').notNull(),
});

export const agentTools = pgTable('agent_tools', {
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  connectionId: ref('connection', 'connection_id').notNull(),
  tool: text('tool').notNull(),
  state: text('state').$type<AssistantState>().notNull(),
  updatedAt: time('updated_at').notNull(),
});

export const sharedAccess = pgTable('shared_access', {
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  ownerId: ref('user', 'owner_id').notNull(),
  kind: text('kind').notNull(),
  state: text('state').$type<Exclude<AssistantState, 'allowed'>>().notNull(),
  updatedAt: time('updated_at').notNull(),
});

export const templateExecutions = pgTable('template_executions', {
  id: text('id')
    .$type<Id<'execution' | 'action'>>()
    .primaryKey()
    .$defaultFn(() => idOf('execution', uuidv7())),
  permissionId: ref('permission', 'permission_id'),
  ownerUserId: ref('user', 'owner_user_id').notNull(),
  requesterUserId: ref('user', 'requester_user_id').notNull(),
  reviewerUserId: ref('user', 'reviewer_user_id').notNull(),
  clientId: text('client_id'),
  capability: text('capability').notNull(),
  effect: text('effect').$type<ExecutionEffect>().notNull(),
  fingerprint: text('fingerprint'),
  idempotencyHash: text('idempotency_hash'),
  status: text('status').$type<ExecutionStatus>().notNull(),
  code: text('code'),
  requestMeta: object('request_meta'),
  resultRef: object('result_ref'),
  parentId: ref('execution', 'parent_id'),
  recordIndex: integer('record_index'),
  expiresAt: time('expires_at').notNull(),
  dispatchedAt: time('dispatched_at'),
  decidedAt: time('decided_at'),
  createdAt: time('created_at').notNull(),
});

export const usedNonces = pgTable('used_nonces', {
  tenant: text('tenant').notNull(),
  nonce: text('nonce').notNull(),
  expiresAt: time('expires_at').notNull(),
});

export const reservedUsernames = pgTable('reserved_usernames', {
  username: text('username').primaryKey(),
  reservedUntil: time('reserved_until').notNull(),
});

export const remoteAssistants = pgTable('remote_assistants', {
  id: id('remoteAssistant'),
  userId: ref('user', 'user_id').notNull(),
  remoteId: text('remote_id').notNull(),
  name: text('name').notNull(),
  ...timestamps,
});

export const assistantCredentials = pgTable('assistant_credentials', {
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  revokedAt: time('revoked_at'),
  authorizedAfter: time('authorized_after'),
  ...timestamps,
});

export const agentKeys = pgTable('agent_keys', {
  id: id('agentKey'),
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  publicKey: text('public_key').notNull(),
  ...timestamps,
});

export const rootKeys = pgTable('root_keys', {
  userId: ref('user', 'user_id').notNull(),
  vouchPublicKey: text('vouch_public_key').notNull(),
  lockPublicKey: text('lock_public_key'),
  lockedAt: time('locked_at'),
  ...timestamps,
});

export const accountKeys = pgTable('account_keys', {
  connectionId: ref('connection', 'connection_id').notNull(),
  ownerId: ref('user', 'owner_id').notNull(),
  sealed: text('sealed').notNull(),
  ...timestamps,
});

export const accountHandoffs = pgTable('account_handoffs', {
  codeHash: text('code_hash').notNull(),
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  sealed: text('sealed').notNull(),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

export const heldAccountKeys = pgTable('held_account_keys', {
  permissionId: ref('permission', 'permission_id').notNull(),
  connectionId: ref('connection', 'connection_id').notNull(),
  holderId: ref('user', 'holder_id').notNull(),
  sealed: text('sealed').notNull(),
  ...timestamps,
});

export const approvalSignatures = pgTable('approval_signatures', {
  permissionId: ref('permission', 'permission_id').notNull(),
  statement: text('statement').notNull(),
  signature: text('signature').notNull(),
  signedAt: time('signed_at').notNull(),
  ...timestamps,
});

export const accountCopies = pgTable('account_copies', {
  connectionId: ref('connection', 'connection_id').notNull(),
  agentKeyId: ref('agentKey', 'agent_key_id').notNull(),
  /** The permission's ID, or `own` for the owner's own agents. */
  scope: text('scope').notNull(),
  permissionId: ref('permission', 'permission_id'),
  sealed: text('sealed').notNull(),
  ...timestamps,
});

export const deviceKeys = pgTable('device_keys', {
  id: id('deviceKey'),
  userId: ref('user', 'user_id').notNull(),
  passkeyId: text('passkey_id'),
  credentialId: text('credential_id').notNull(),
  name: text('name').notNull(),
  publicKey: text('public_key').notNull(),
  vouch: text('vouch').notNull(),
  rootCopy: text('root_copy').notNull(),
  ...timestamps,
});

export const deviceJoins = pgTable('device_joins', {
  userId: ref('user', 'user_id').notNull(),
  passkeyId: text('passkey_id'),
  credentialId: text('credential_id').notNull(),
  name: text('name').notNull(),
  publicKey: text('public_key').notNull(),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

export const signInAsks = pgTable('sign_in_asks', {
  userId: ref('user', 'user_id').notNull(),
  clientName: text('client_name').notNull(),
  publicKey: text('public_key').notNull(),
  answer: text('answer'),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

export const peerKeys = pgTable('peer_keys', {
  server: text('server').notNull(),
  kid: text('kid').notNull(),
  publicKey: text('public_key').notNull(),
  status: text('status').$type<'pinned' | 'refused'>().notNull(),
  signs: boolean('signs').notNull().default(false),
  seenAt: time('seen_at').notNull(),
  ...timestamps,
});

export const accessNicknames = pgTable('access_nicknames', {
  userId: ref('user', 'user_id').notNull(),
  targetId: ref('user', 'target_user_id').notNull(),
  nickname: text('nickname').notNull(),
  ...timestamps,
});

export const contactPreferences = pgTable('contact_preferences', {
  addressHash: text('address_hash').primaryKey(),
  blockedAll: boolean('blocked_all').notNull().default(false),
  blockedAskers: refs('user', 'blocked_askers').notNull().default([]),
  ...timestamps,
});

export const personBlocks = pgTable('person_blocks', {
  blockerId: ref('user', 'blocker_id').notNull(),
  blockedId: ref('user', 'blocked_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const serverBlocks = pgTable('server_blocks', {
  blockerId: ref('user', 'blocker_id').notNull(),
  server: text('server').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const shareLinks = pgTable('share_links', {
  id: id('shareLink'),
  ownerId: ref('user', 'owner_id').notNull(),
  capability: text('capability').notNull(),
  connectionId: ref('connection', 'connection_id'),
  input: object('input').notNull(),
  terms: object('terms').notNull(),
  tokenHash: text('token_hash').notNull(),
  tokenPrefix: text('token_prefix').notNull(),
  label: text('label'),
  status: text('status').$type<ShareLink['status']>().notNull().default('active'),
  validFrom: time('valid_from').notNull(),
  expiresAt: time('expires_at').notNull(),
  maxUses: integer('max_uses'),
  uses: integer('uses').notNull().default(0),
  lastUsedAt: time('last_used_at'),
  revokedAt: time('revoked_at'),
  revokeReason: text('revoke_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const savedShareLinks = pgTable('saved_share_links', {
  id: id('savedShareLink'),
  userId: ref('user', 'user_id').notNull(),
  linkId: ref('shareLink', 'link_id').notNull(),
  nickname: text('nickname'),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const pushDevices = pgTable('push_devices', {
  id: id('pushDevice'),
  userId: ref('user', 'user_id').notNull(),
  platform: text('platform').$type<PushDevice['platform']>().notNull(),
  appId: text('app_id').notNull(),
  environment: text('environment').$type<PushDevice['environment']>().notNull(),
  token: text('token').notNull(),
  publicKey: text('public_key').notNull(),
  authSecret: text('auth_secret').notNull(),
  groups: list('groups').$type<PushGroup[]>().notNull(),
  locale: text('locale'),
  sessionHash: text('session_hash').notNull(),
  installId: text('install_id'),
  lastSeenAt: time('last_seen_at').notNull(),
  ...timestamps,
});

export const notifications = pgTable('notifications', {
  id: id('notification'),
  userId: ref('user', 'user_id').notNull(),
  kind: text('kind').$type<NotificationKind>().notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: text('subject_id').notNull(),
  aboutId: ref('user', 'about_id'),
  payload: object('payload').notNull(),
  createdAt: time('created_at').notNull(),
  resolvedAt: time('resolved_at'),
  clearedAt: time('cleared_at'),
  emailSentAt: time('email_sent_at'),
});

export const pushDeliveries = pgTable('push_deliveries', {
  id: id('pushDelivery'),
  notificationId: ref('notification', 'notification_id').notNull(),
  deviceId: ref('pushDevice', 'device_id').notNull(),
  action: text('action').$type<'show' | 'clear'>().notNull(),
  attempts: integer('attempts').notNull(),
  nextAttemptAt: time('next_attempt_at').notNull(),
  finishedAt: time('finished_at'),
  outcome: text('outcome'),
  createdAt: time('created_at').notNull(),
});

export const mcpSubscriptions = pgTable('mcp_subscriptions', {
  id: ref('mcpSubscription', 'id').primaryKey(),
  userId: ref('user', 'user_id').notNull(),
  clientId: text('client_id').notNull(),
  eventName: text('event_name').$type<McpEventName>().notNull(),
  resourceId: text('resource_id').$type<McpResourceId>().notNull(),
  permissionId: ref('permission', 'permission_id'),
  callbackUrl: text('callback_url').notNull(),
  secret: text('secret').notNull(),
  verifiedAt: time('verified_at').notNull(),
  expiresAt: time('expires_at').notNull(),
  stoppedAt: time('stopped_at'),
  observedStatus: text('observed_status'),
  checkedAt: time('checked_at').notNull(),
  createdAt: time('created_at').notNull(),
});

export const mcpDeliveries = pgTable('mcp_deliveries', {
  id: ref('mcpDelivery', 'id').primaryKey(),
  subscriptionId: ref('mcpSubscription', 'subscription_id').notNull(),
  body: text('body').notNull(),
  attempts: integer('attempts').notNull(),
  nextAttemptAt: time('next_attempt_at').notNull(),
  finishedAt: time('finished_at'),
  createdAt: time('created_at').notNull(),
});

export const agentQuestions = pgTable('agent_questions', {
  id: ref('question', 'id').primaryKey(),
  askerId: ref('user', 'asker_id').notNull(),
  askerClientId: text('asker_client_id').notNull(),
  ownerId: ref('user', 'owner_id').notNull(),
  agent: text('agent'),
  question: text('question').notNull(),
  digest: text('digest').notNull(),
  recipients: list('recipients').notNull(),
  status: text('status').$type<StoredQuestionStatus>().notNull(),
  expiresAt: time('expires_at').notNull(),
  decidedAt: time('decided_at'),
  answeredAt: time('answered_at'),
  createdAt: time('created_at').notNull(),
});

export const questionAnswers = pgTable('question_answers', {
  questionId: ref('question', 'question_id').notNull(),
  clientId: text('client_id').notNull(),
  answer: text('answer').notNull(),
  answeredAt: time('answered_at').notNull(),
});

export const deviceAsks = pgTable('device_asks', {
  id: id('deviceAsk'),
  ownerId: ref('user', 'owner_id').notNull(),
  connectionId: ref('connection', 'connection_id').notNull(),
  capability: text('capability').notNull(),
  question: object('question').notNull(),
  publicKey: text('public_key').notNull(),
  answer: text('answer'),
  holderId: ref('user', 'holder_id').notNull(),
  clientId: text('client_id').notNull(),
  permissionId: ref('permission', 'permission_id'),
  createdAt: time('created_at').notNull().defaultNow(),
  answeredAt: time('answered_at'),
  expiresAt: time('expires_at').notNull(),
});

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
});

export const invites = pgTable('invites', {
  id: id('invite'),
  email: text('email').notNull(),
  role: text('role').$type<Role>().notNull(),
  tokenHash: text('token_hash').notNull(),
  invitedBy: ref('user', 'invited_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
});

export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStart: bigint('window_start', { mode: 'number' }).notNull(),
  count: integer('count').notNull(),
  windowSeconds: integer('window_seconds').notNull().default(86400),
});

export const auditEvents = pgTable('audit_events', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  occurredAt: time('occurred_at').notNull(),
  actorType: text('actor_type').$type<AuditActorType>().notNull(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: text('subject_id'),
  before: object('before'),
  after: object('after'),
  traceId: text('trace_id'),
  ipHash: text('ip_hash'),
});

/** Access-log rows and audit events kept until the storage can record them (D245). */
export const eventOutbox = pgTable('event_outbox', {
  id: text('id').primaryKey(),
  kind: text('kind').$type<'access' | 'audit'>().notNull(),
  row: object('row').notNull(),
  attempts: integer('attempts').notNull().default(0),
  dueAt: time('due_at').notNull(),
  createdAt: time('created_at').notNull(),
});

/** Staged attachment uploads for writes such as `send_email` (D271). */
export const attachmentUploads = pgTable('attachment_uploads', {
  id: id('upload'),
  ownerId: ref('user', 'owner_id').notNull(),
  clientId: text('client_id').notNull(),
  filename: text('filename').notNull(),
  mediaType: text('media_type').notNull(),
  expectedBytes: integer('expected_bytes').notNull(),
  sizeBytes: integer('size_bytes'),
  sha256: text('sha256'),
  status: text('status').$type<AttachmentUploadStatus>().notNull().default('pending'),
  actionId: ref('action', 'action_id'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull(),
});

/** Vault-sealed byte chunks for staged uploads when no external `BlobStore` is set (D271). */
export const attachmentUploadChunks = pgTable('attachment_upload_chunks', {
  uploadId: ref('upload', 'upload_id').notNull(),
  seq: integer('seq').notNull(),
  sealed: text('sealed').notNull(),
});

// Better Auth's tables, which it writes (D118): read for people and swept when they expire.

export const user = pgTable('user', {
  id: ref('user', 'id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  ...timestamps,
  twoFactorEnabled: boolean('two_factor_enabled').default(false),
  role: text('role').default('member'),
  username: text('username'),
  usernameConfirmed: boolean('username_confirmed').default(false),
  publicProfile: boolean('public_profile').default(false),
  requireOwnAgentApproval: boolean('require_own_agent_approval').default(false),
  locale: text('locale').default('en-GB'),
  timezone: text('timezone').default('Europe/London'),
  guest: boolean('guest').default(false),
  approval: text('approval').$type<Approval>(),
});

export const session = pgTable('session', {
  id: text('id').primaryKey(),
  expiresAt: time('expires_at').notNull(),
  token: text('token').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull(),
});

export const account = pgTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: ref('user', 'user_id').notNull(),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: time('access_token_expires_at'),
  refreshTokenExpiresAt: time('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull(),
});

/** A person's passkeys (D192): read only to tell whether they sign in for themselves. */
export const passkey = pgTable('passkey', {
  id: text('id').primaryKey(),
  name: text('name'),
  publicKey: text('public_key').notNull(),
  userId: ref('user', 'user_id').notNull(),
  credentialID: text('credential_id').notNull(),
  counter: integer('counter').notNull(),
  deviceType: text('device_type').notNull(),
  backedUp: boolean('backed_up').notNull(),
  transports: text('transports'),
  createdAt: time('created_at'),
  aaguid: text('aaguid'),
});

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

export const oauthClient = pgTable('oauth_client', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  clientSecret: text('client_secret'),
  clientDiscoveryId: text('client_discovery_id'),
  disabled: boolean('disabled').default(false),
  skipConsent: boolean('skip_consent'),
  enableEndSession: boolean('enable_end_session'),
  subjectType: text('subject_type'),
  scopes: list('scopes'),
  clientCredentialsScopes: list('client_credentials_scopes'),
  userId: text('user_id'),
  createdAt: time('created_at'),
  updatedAt: time('updated_at'),
  name: text('name'),
  uri: text('uri'),
  icon: text('icon'),
  contacts: list('contacts'),
  tos: text('tos'),
  policy: text('policy'),
  softwareId: text('software_id'),
  softwareVersion: text('software_version'),
  softwareStatement: text('software_statement'),
  redirectUris: list('redirect_uris').notNull(),
  postLogoutRedirectUris: list('post_logout_redirect_uris'),
  backchannelLogoutUri: text('backchannel_logout_uri'),
  backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
  applicationType: text('application_type'),
  jwks: text('jwks'),
  jwksUri: text('jwks_uri'),
  grantTypes: list('grant_types'),
  responseTypes: list('response_types'),
  requirePKCE: boolean('require_pkce'),
  dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').default(false),
  referenceId: text('reference_id'),
  metadata: opaque('metadata'),
});

/** The columns an OAuth token has in both of Better Auth's token tables. */
const token = () => ({
  id: text('id').primaryKey(),
  token: text('token').notNull(),
  clientId: text('client_id').notNull(),
  sessionId: text('session_id'),
  referenceId: text('reference_id'),
  authorizationCodeId: text('authorization_code_id'),
  resources: list('resources'),
  requestedUserInfoClaims: list('requested_user_info_claims'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull(),
  revoked: time('revoked'),
  confirmation: opaque('confirmation'),
  scopes: list('scopes').notNull(),
});

export const oauthRefreshToken = pgTable('oauth_refresh_token', {
  ...token(),
  userId: text('user_id').notNull(),
  rotatedAt: time('rotated_at'),
  rotationReplayResponse: text('rotation_replay_response'),
  rotationReplayExpiresAt: time('rotation_replay_expires_at'),
  authTime: time('auth_time'),
});

export const oauthAccessToken = pgTable('oauth_access_token', {
  ...token(),
  userId: text('user_id'),
  refreshId: text('refresh_id'),
});

export const oauthConsent = pgTable('oauth_consent', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  userId: ref('user', 'user_id'),
  referenceId: text('reference_id'),
  resources: list('resources'),
  requestedUserInfoClaims: list('requested_user_info_claims'),
  scopes: list('scopes').notNull(),
  createdAt: time('created_at').notNull(),
  updatedAt: time('updated_at').notNull(),
  redirectUri: text('redirect_uri'),
});

export const oauthClientAssertion = pgTable('oauth_client_assertion', {
  id: text('id').primaryKey(),
  expiresAt: time('expires_at').notNull(),
});

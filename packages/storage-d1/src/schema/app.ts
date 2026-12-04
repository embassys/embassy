/** Tables the tenant owns, for SQLite (D1). Better Auth's tables are in `auth.ts`. */
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type {
  AccessAction,
  AttachmentUploadStatus,
  AuditActorType,
  AutoScores,
  ExecutionEffect,
  ExecutionStatus,
  McpEventName,
  StoredQuestionStatus,
  NotificationKind,
  PushDevice,
  PushGroup,
} from '@embassys/storage';
import { uuidv7 } from '@embassys/storage-sql/ids';
import { passkey, user } from './auth.ts';

// SQLite has no time type; times are milliseconds since the epoch, set by the app.
const time = <N extends string>(name: N) => integer(name, { mode: 'timestamp_ms' });
const timestamps = {
  createdAt: time('created_at')
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: time('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
};
/** IDs are UUIDv7, made by the server, so they sort by when they were made. */
const uuid = <N extends string>(name: N) => text(name).$defaultFn(uuidv7);

/** A provider account an owner connected, with its tokens sealed by the vault. */
export const connections = sqliteTable(
  'connections',
  {
    id: uuid('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connector: text('connector').notNull(),
    /** The provider's stable account ID. */
    subject: text('subject').notNull(),
    label: text('label').notNull(),
    scopes: text('scopes', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    accessToken: text('access_token').notNull(),
    refreshToken: text('refresh_token'),
    expiresAt: time('expires_at'),
    /** `active`, or `reconnect_required` after the provider refused the tokens. */
    status: text('status').notNull().default('active'),
    /** Who holds the refresh lease (D246), and until when; both null when nobody does. */
    refreshHolder: text('refresh_holder'),
    refreshUntil: time('refresh_until'),
    ...timestamps,
  },
  (t) => [uniqueIndex('connections_owner_account').on(t.ownerId, t.connector, t.subject)],
);

/**
 * The kinds of data an owner connected on an account (calendar, email,
 * documents), which the apps show as separate connections. Disconnecting
 * one pauses only the permissions that use it.
 */
export const connectionProducts = sqliteTable(
  'connection_products',
  {
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    /** `connected` or `disconnected`. */
    status: text('status').notNull().default('connected'),
    visibleOnProfile: integer('visible_on_profile', { mode: 'boolean' }).notNull().default(false),
    /** The time its searches keep to (D249): `{from, to}`, each a day, a period or null. */
    searchWindow: text('search_window', { mode: 'json' }).$type<Record<string, unknown>>(),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
    disconnectedAt: time('disconnected_at'),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.kind] })],
);

/** An OAuth connect flow in progress, keyed by its `state`. */
export const connectionAttempts = sqliteTable('connection_attempts', {
  state: text('state').primaryKey(),
  ownerId: text('owner_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  connector: text('connector').notNull(),
  codeVerifier: text('code_verifier').notNull(),
  /** The one kind of data asked for; null asks for all of the connector's. */
  kind: text('kind'),
  /** Where the browser returns once connected, for the phone apps; null for Embassy's pages. */
  returnTo: text('return_to'),
  expiresAt: time('expires_at').notNull(),
});

/** Every capability run, successful or not. Never stores the records returned. */
export const accessLog = sqliteTable(
  'access_log',
  {
    id: uuid('id').primaryKey(),
    at: time('at')
      .notNull()
      .$defaultFn(() => new Date()),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Who asked: an OAuth client ID for MCP, `app` for the owner's own apps. */
    actor: text('actor').notNull(),
    capability: text('capability').notNull(),
    connectionId: text('connection_id').references(() => connections.id, { onDelete: 'set null' }),
    /** The person whose assistant asked; the owner for their own. */
    requesterId: text('requester_id').references(() => user.id, { onDelete: 'set null' }),
    /** The permission the call ran under, if any. */
    permissionId: text('permission_id').references(() => permissions.id, {
      onDelete: 'set null',
    }),
    /** `ok` or a failure reason. */
    outcome: text('outcome').notNull(),
    records: integer('records'),
    /** The client API's template the call ran, such as `calendar.read@1`. */
    template: text('template'),
    /** The size of what was returned, in bytes. */
    bytes: integer('bytes').notNull().default(0),
    latencyMs: integer('latency_ms'),
    traceId: text('trace_id'),
    /** The client API's access log `action`: `query`, `execute` or `download`; null before it was recorded. */
    action: text('action').$type<AccessAction>(),
    /** The parts returned, by the client API's `returned_fields` names; null before they were recorded. */
    fields: text('fields', { mode: 'json' }).$type<string[]>(),
    /** The share link the call read through, if any. */
    shareLinkId: text('share_link_id').references((): AnySQLiteColumn => shareLinks.id, {
      onDelete: 'set null',
    }),
    /** The server approved this use itself, its tool set to Auto (D264): the tool and its note. */
    auto: text('auto', { mode: 'json' }).$type<{
      tool: string;
      note: string;
      scores?: AutoScores;
    }>(),
  },
  (t) => [
    index('access_log_owner_at').on(t.ownerId, t.at),
    index('access_log_requester_at').on(t.requesterId, t.at),
    index('access_log_permission_at').on(t.permissionId, t.at),
    index('access_log_share_link_at').on(t.shareLinkId, t.at),
  ],
);

/** A request from one person to use another's accounts, and the permission it becomes. */
export const permissions = sqliteTable(
  'permissions',
  {
    id: uuid('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    holderId: text('holder_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    capability: text('capability').notNull(),
    terms: text('terms', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    termsKey: text('terms_key').notNull(),
    purpose: text('purpose').notNull(),
    requestedBy: text('requested_by'),
    /** `pending`, `approved`, `denied`, `withdrawn`, `revoked` or `expired` (a lapsed request). */
    status: text('status').notNull().default('pending'),
    requestExpiresAt: time('request_expires_at').notNull(),
    askedUntil: time('asked_until'),
    once: integer('once', { mode: 'boolean' }).notNull().default(false),
    validUntil: time('valid_until'),
    connectionIds: text('connection_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    uses: integer('uses').notNull().default(0),
    lastUsedAt: time('last_used_at'),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
    decidedAt: time('decided_at'),
    /** The owner's note on approving or denying, the client API's `decision_note`. */
    decisionNote: text('decision_note'),
    endedAt: time('ended_at'),
    endedBy: text('ended_by'),
    /** Why it was revoked, the client API's `revoke_reason`. */
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    index('permissions_owner').on(t.ownerId, t.createdAt),
    index('permissions_holder').on(t.holderId, t.createdAt),
    index('permissions_live').on(t.ownerId, t.holderId, t.capability, t.status),
    // One waiting request per holder for the same thing; a second ask joins it.
    uniqueIndex('permissions_one_pending')
      .on(t.holderId, t.ownerId, t.capability, t.termsKey)
      .where(sql`status = 'pending'`),
  ],
);

/**
 * The holder's exception for one of their assistants on one permission:
 * Ask me, Blocked, or Allowed on some of their accounts. Plain Allowed has no
 * row, so an assistant connected later starts there.
 */
export const permissionAssistants = sqliteTable(
  'permission_assistants',
  {
    permissionId: text('permission_id')
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
    /** The assistant's OAuth client ID. */
    clientId: text('client_id').notNull(),
    /** `ask`, `blocked` or `allowed`. */
    state: text('state').notNull(),
    /** For `allowed`: the only accounts it may use; null for all. */
    connectionIds: text('connection_ids', { mode: 'json' }).$type<string[]>(),
    updatedAt: time('updated_at').notNull(),
    /** When it was carried over to `own_access` (D187), on an own permission; null otherwise. */
    carriedAt: time('carried_at'),
  },
  (t) => [primaryKey({ columns: [t.permissionId, t.clientId] })],
);

/**
 * One of a person's own assistants on one kind of data on one of their
 * accounts (D187): `ask` or `blocked` on every use of their own data that
 * would touch it, under any of their own permissions. Allowed has no row.
 */
export const ownAccess = sqliteTable(
  'own_access',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The assistant's OAuth client ID. */
    clientId: text('client_id').notNull(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    /** The kind of data, as `connection_products.kind`. */
    kind: text('kind').notNull(),
    /** `ask` or `blocked`. */
    state: text('state').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId, t.connectionId, t.kind] })],
);

/**
 * A person's setting for one tool on one of their accounts, for all their
 * agents (D263): `allowed`, `ask` or `blocked`. No row: the built-in
 * default, Allowed for a read and Ask each time for a write.
 */
export const toolDefaults = sqliteTable(
  'tool_defaults',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    /** The tool: a capability's ID, with `:details` for its detailed read. */
    tool: text('tool').notNull(),
    /** `allowed`, `ask` or `blocked`. */
    state: text('state').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.connectionId, t.tool] })],
);

/**
 * One agent's own setting for one tool on one of its person's accounts
 * (D263), over the setting for all their agents. No row: it follows that.
 */
export const agentTools = sqliteTable(
  'agent_tools',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The agent's OAuth client ID. */
    clientId: text('client_id').notNull(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    /** The tool: a capability's ID, with `:details` for its detailed read. */
    tool: text('tool').notNull(),
    /** `allowed`, `ask` or `blocked`. */
    state: text('state').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId, t.connectionId, t.tool] })],
);

/**
 * One of a person's agents on what one other person shares with them of one
 * kind of data (D187): `ask` or `blocked` on every permission that person
 * gives them of that kind, now or later. Allowed has no row.
 */
export const sharedAccess = sqliteTable(
  'shared_access',
  {
    /** Who holds the permissions: the agent's person. */
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The agent's OAuth client ID. */
    clientId: text('client_id').notNull(),
    /** Who gives them. */
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The kind of data, as `connection_products.kind`. */
    kind: text('kind').notNull(),
    /** `ask` or `blocked`. */
    state: text('state').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId, t.ownerId, t.kind] })],
);

/**
 * Reads and writes under a permission: one row per read that ran and per
 * write held for confirmation. A read keeps
 * its inputs in `request_meta` and its records' IDs and digests, per account,
 * in `result_ref`, never their content; after expiry both are cleared and the
 * row stays, so following the request answers that the result expired. A
 * write keeps its input, sealed by the vault, in `request_meta` until it can
 * no longer be sent, and its receipt, sealed, in `result_ref`. One read row
 * covers every account it read, and a record opened from a read names its
 * read in `parent_id`.
 */
export const templateExecutions = sqliteTable(
  'template_executions',
  {
    id: uuid('id').primaryKey(),
    /** The permission it ran under; null only for reads of one's own accounts from before D42. */
    permissionId: text('permission_id').references(() => permissions.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The holder, whose assistant asked. */
    requesterUserId: text('requester_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Who decides it while it is `pending_review`: the holder (Ask me) or the owner. */
    reviewerUserId: text('reviewer_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The assistant's OAuth client ID (the client API's `credential_id`); null for a write from the app. */
    clientId: text('client_id'),
    /** Embassy's capability, from which the client API's `template_ref` is named. */
    capability: text('capability').notNull(),
    /** `read` or `mutation`. */
    effect: text('effect').$type<ExecutionEffect>().notNull(),
    /** For a read, from its inputs and accounts, so following a request finds it. */
    fingerprint: text('fingerprint'),
    /** For a write, from its content, so the same write is the same row. */
    idempotencyHash: text('idempotency_hash'),
    /** The client API's: `pending_review`, `running`, `succeeded`, `rejected`, `expired`, `failed`, `unknown`. */
    status: text('status').$type<ExecutionStatus>().notNull(),
    /** Why a write failed. */
    code: text('code'),
    /** A read's inputs, or a write's sealed input (`sealed`) and whether the owner checks after the holder (`then_owner`). */
    requestMeta: text('request_meta', { mode: 'json' }).$type<Record<string, unknown>>(),
    /** A read's record IDs and digests per account, or a write's sealed receipt; never content. */
    resultRef: text('result_ref', { mode: 'json' }).$type<Record<string, unknown>>(),
    /** For a record opened from a read: that read, and the record's index in it. */
    parentId: text('parent_id').references((): AnySQLiteColumn => templateExecutions.id, {
      onDelete: 'cascade',
    }),
    recordIndex: integer('record_index'),
    /** A read is kept until then; a held write lapses then. */
    expiresAt: time('expires_at').notNull(),
    dispatchedAt: time('dispatched_at'),
    decidedAt: time('decided_at'),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    check('template_executions_effect_valid', sql`${t.effect} in ('read', 'mutation')`),
    check(
      'template_executions_status_valid',
      sql`${t.status} in ('pending_review', 'running', 'succeeded', 'rejected', 'expired', 'failed', 'unknown')`,
    ),
    index('template_executions_follow').on(
      t.permissionId,
      t.requesterUserId,
      t.clientId,
      t.capability,
      t.fingerprint,
      t.createdAt,
    ),
    index('template_executions_permission_created').on(t.permissionId, t.createdAt),
    index('template_executions_owner_status').on(t.ownerUserId, t.status),
    index('template_executions_reviewer_waiting')
      .on(t.reviewerUserId)
      .where(sql`status = 'pending_review'`),
    index('template_executions_expires').on(t.expiresAt),
    // The holder's kept reads of one owner's data, where a record opens from.
    index('template_executions_recent').on(
      t.requesterUserId,
      t.clientId,
      t.ownerUserId,
      t.capability,
      t.createdAt,
    ),
    // One opened record per record of a read, and one held attachment per
    // attachment (keyed `attachment:<read>:<record>:<attachment>`).
    uniqueIndex('template_executions_opened')
      .on(t.parentId, t.recordIndex)
      .where(sql`idempotency_hash is null`),
    uniqueIndex('template_executions_attachment')
      .on(t.idempotencyHash)
      .where(sql`effect = 'read' and idempotency_hash is not null`),
    // One live write per content under a permission: asking again is the same
    // write, one whose outcome is not known too (D244).
    uniqueIndex('template_executions_one_live')
      .on(t.permissionId, t.idempotencyHash)
      .where(
        sql`effect = 'mutation' and status in ('pending_review', 'running', 'succeeded', 'unknown')`,
      ),
  ],
);

/** Signature nonces seen on inbound federation calls, kept until they expire. */
export const usedNonces = sqliteTable(
  'used_nonces',
  {
    tenant: text('tenant').notNull(),
    nonce: text('nonce').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.nonce] }),
    index('used_nonces_expires').on(t.expiresAt),
  ],
);

/** Usernames nobody may take until the time given, such as a deleted person's. */
export const reservedUsernames = sqliteTable('reserved_usernames', {
  username: text('username').primaryKey(),
  reservedUntil: time('reserved_until').notNull(),
});

/**
 * An assistant of a person on another server, by its ID on their server, and the stand-in client ID it has here
 * (`remote:<id>`). The person is a stand-in account whose username is their
 * address, such as `ann@family`.
 */
export const remoteAssistants = sqliteTable(
  'remote_assistants',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    remoteId: text('remote_id').notNull(),
    name: text('name').notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex('remote_assistants_user_remote').on(t.userId, t.remoteId)],
);

/**
 * An assistant a person disconnected, and since when tokens for it work. The
 * assistant itself is Better Auth's OAuth consent for `client_id`.
 */
export const assistantCredentials = sqliteTable(
  'assistant_credentials',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    revokedAt: time('revoked_at'),
    authorizedAfter: time('authorized_after'),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);

/**
 * An assistant's key pair for one sign-in (D198): the public half only. The
 * private half travels in the assistant's tokens; `updated_at` is when it was
 * last carried into new ones.
 */
export const agentKeys = sqliteTable(
  'agent_keys',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    publicKey: text('public_key').notNull(),
    ...timestamps,
  },
  (t) => [index('agent_keys_user_client').on(t.userId, t.clientId)],
);

/**
 * A person's root (D198, D200): only the public halves of its vouch key,
 * which verifies that a device is theirs, and of its lock key, which their
 * account keys are locked to. The root itself never reaches the server.
 * `locked_at` is when they locked their accounts.
 */
export const rootKeys = sqliteTable('root_keys', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  vouchPublicKey: text('vouch_public_key').notNull(),
  lockPublicKey: text('lock_public_key'),
  lockedAt: time('locked_at'),
  ...timestamps,
});

/**
 * A locked account's key (D200), locked to its owner's root (Row K) and
 * sealed by the vault. It goes with the account.
 */
export const accountKeys = sqliteTable(
  'account_keys',
  {
    connectionId: text('connection_id')
      .primaryKey()
      .references(() => connections.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    sealed: text('sealed').notNull(),
    ...timestamps,
  },
  (t) => [index('account_keys_owner').on(t.ownerId)],
);

/**
 * A locked account's key locked to the root of the person a permission is
 * for (Row H, D202), sealed by the vault, so their devices give it to their
 * agents. It goes with the permission, the account and that person.
 */
export const heldAccountKeys = sqliteTable(
  'held_account_keys',
  {
    permissionId: text('permission_id')
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    holderId: text('holder_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    sealed: text('sealed').notNull(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.permissionId, t.connectionId] }),
    index('held_account_keys_holder').on(t.holderId),
  ],
);

/**
 * A device's approval of a permission over locked accounts (D202): what the
 * root's vouch key signed, and the signature. It goes with the permission.
 */
export const approvalSignatures = sqliteTable('approval_signatures', {
  permissionId: text('permission_id')
    .primaryKey()
    .references(() => permissions.id, { onDelete: 'cascade' }),
  statement: text('statement').notNull(),
  signature: text('signature').notNull(),
  signedAt: time('signed_at').notNull(),
  ...timestamps,
});

/**
 * Account keys a device handed to an assistant being let in (D201), until it
 * exchanges its authorization code: by the code's hash, locked with a key
 * from the code and sealed by the vault. Taken once; expired ones are
 * deleted as the next is kept.
 */
export const accountHandoffs = sqliteTable('account_handoffs', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  clientId: text('client_id').notNull(),
  sealed: text('sealed').notNull(),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

/**
 * A locked account's key locked to one agent key (Row B, D200), sealed by
 * the vault: for the owner's own agents (`scope` `own`) or under one
 * permission (`scope` its ID). It goes with the account, the agent key and
 * the permission.
 */
export const accountCopies = sqliteTable(
  'account_copies',
  {
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    agentKeyId: text('agent_key_id')
      .notNull()
      .references(() => agentKeys.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    permissionId: text('permission_id').references(() => permissions.id, { onDelete: 'cascade' }),
    sealed: text('sealed').notNull(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.agentKeyId, t.scope] }),
    index('account_copies_agent').on(t.agentKeyId),
  ],
);

/**
 * A person's device (D198): one of their passkeys, or an app's key with no
 * passkey (`passkey_id` null, D223), its encryption public key, the root's
 * vouch for it, and the root locked to that key (Row D, sealed by the
 * vault). A passkey's goes with the passkey; `updated_at` is when it last
 * opened its copy of the root.
 */
export const deviceKeys = sqliteTable(
  'device_keys',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    passkeyId: text('passkey_id').references(() => passkey.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    name: text('name').notNull(),
    publicKey: text('public_key').notNull(),
    vouch: text('vouch').notNull(),
    rootCopy: text('root_copy').notNull(),
    ...timestamps,
  },
  (t) => [
    index('device_keys_user').on(t.userId),
    uniqueIndex('device_keys_passkey').on(t.passkeyId),
    uniqueIndex('device_keys_credential').on(t.userId, t.credentialId),
  ],
);

/**
 * A passkey or an app's key (`passkey_id` null, D223) asking to become one
 * of the person's devices (D206), until a device of theirs approves it or it
 * expires: one per person, and a passkey's goes with the passkey.
 */
export const deviceJoins = sqliteTable('device_joins', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  passkeyId: text('passkey_id').references(() => passkey.id, { onDelete: 'cascade' }),
  credentialId: text('credential_id').notNull(),
  name: text('name').notNull(),
  publicKey: text('public_key').notNull(),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

/** An agent's sign-in asking the person's phone to unlock their accounts (D231): one per person. */
export const signInAsks = sqliteTable('sign_in_asks', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  clientName: text('client_name').notNull(),
  publicKey: text('public_key').notNull(),
  answer: text('answer'),
  expiresAt: time('expires_at').notNull(),
  ...timestamps,
});

/**
 * What an address emailed as a guest asked not to get (D129), by the server's
 * keyed hash of the address, never the address. The people blocked are a
 * JSON list of IDs, not references, so blocking someone outlives their account.
 */
export const contactPreferences = sqliteTable('contact_preferences', {
  addressHash: text('address_hash').primaryKey(),
  blockedAll: integer('blocked_all', { mode: 'boolean' }).notNull().default(false),
  blockedAskers: text('blocked_askers', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  ...timestamps,
});

/**
 * People a person blocked (D144): someone here, or the stand-in of someone
 * on another server, which is kept while it is blocked. Either account's
 * deletion ends the block.
 */
export const personBlocks = sqliteTable(
  'person_blocks',
  {
    blockerId: text('blocker_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    blockedId: text('blocked_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.blockerId, t.blockedId] }),
    index('person_blocks_blocked_idx').on(t.blockedId),
  ],
);

/**
 * Other servers' signing keys as this server first saw them (D205): one
 * pinned per key ID, and a different key the directory or a call showed
 * later, refused until the admin trusts it. `signs` is true once the
 * server's answers came signed, after which an unsigned one is refused.
 */
export const peerKeys = sqliteTable(
  'peer_keys',
  {
    server: text('server').notNull(),
    kid: text('kid').notNull(),
    publicKey: text('public_key').notNull(),
    status: text('status').$type<'pinned' | 'refused'>().notNull(),
    signs: integer('signs', { mode: 'boolean' }).notNull().default(false),
    seenAt: time('seen_at').notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.server, t.kid] })],
);

/** Servers a person blocked, by their name in the directory (D144). */
export const serverBlocks = sqliteTable(
  'server_blocks',
  {
    blockerId: text('blocker_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    server: text('server').notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.blockerId, t.server] }),
    index('server_blocks_server_idx').on(t.server),
  ],
);

/** A person's private names for people they share with. */
export const accessNicknames = sqliteTable(
  'access_nicknames',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    targetId: text('target_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    nickname: text('nickname').notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.userId, t.targetId] })],
);

/** Phone app installs that receive push notifications. */
/** Share links: one fixed read of one account, by whoever holds the token. */
export const shareLinks = sqliteTable(
  'share_links',
  {
    id: uuid('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    capability: text('capability').notNull(),
    connectionId: text('connection_id').references(() => connections.id, {
      onDelete: 'set null',
    }),
    input: text('input', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    terms: text('terms', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    /** SHA-256 of the token, hex; the token itself is never kept. */
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    label: text('label'),
    /** `active` or `revoked`. */
    status: text('status').notNull().default('active'),
    validFrom: time('valid_from').notNull(),
    expiresAt: time('expires_at').notNull(),
    maxUses: integer('max_uses'),
    uses: integer('uses').notNull().default(0),
    lastUsedAt: time('last_used_at'),
    revokedAt: time('revoked_at'),
    revokeReason: text('revoke_reason'),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex('share_links_token').on(t.tokenHash),
    index('share_links_owner').on(t.ownerId, t.createdAt),
  ],
);

/** Share links people kept in their lists, with their own names for them. */
export const savedShareLinks = sqliteTable(
  'saved_share_links',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    linkId: text('link_id')
      .notNull()
      .references(() => shareLinks.id, { onDelete: 'cascade' }),
    nickname: text('nickname'),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex('saved_share_links_user_link').on(t.userId, t.linkId)],
);

export const pushDevices = sqliteTable(
  'push_devices',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    platform: text('platform').$type<PushDevice['platform']>().notNull(),
    appId: text('app_id').notNull(),
    environment: text('environment').$type<PushDevice['environment']>().notNull(),
    token: text('token').notNull(),
    publicKey: text('public_key').notNull(),
    authSecret: text('auth_secret').notNull(),
    groups: text('groups', { mode: 'json' }).$type<PushGroup[]>().notNull(),
    locale: text('locale'),
    sessionHash: text('session_hash').notNull(),
    installId: text('install_id'),
    lastSeenAt: time('last_seen_at').notNull(),
    ...timestamps,
  },
  (t) => [
    check('push_devices_platform', sql`${t.platform} in ('apns', 'fcm')`),
    check('push_devices_environment', sql`${t.environment} in ('development', 'production')`),
    uniqueIndex('push_devices_token').on(t.platform, t.token),
    index('push_devices_user').on(t.userId),
    index('push_devices_session').on(t.sessionHash),
  ],
);

/** Questions to an owner's device, with the answer encrypted to a key only the asker holds (D19). */
export const deviceAsks = sqliteTable(
  'device_asks',
  {
    id: uuid('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    capability: text('capability').notNull(),
    question: text('question', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    publicKey: text('public_key').notNull(),
    answer: text('answer'),
    holderId: text('holder_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    permissionId: text('permission_id').references(() => permissions.id, { onDelete: 'cascade' }),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
    answeredAt: time('answered_at'),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [
    index('device_asks_device').on(t.ownerId, t.connectionId, t.createdAt),
    index('device_asks_permission').on(t.permissionId),
    index('device_asks_expires').on(t.expiresAt),
  ],
);

/** What each person is told once, so the same news is never sent twice. */
export const notifications = sqliteTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<NotificationKind>().notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    /** Who it is about, for the throttle; not a foreign key, so the row outlives them. */
    aboutId: text('about_id'),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: time('created_at').notNull(),
    resolvedAt: time('resolved_at'),
    clearedAt: time('cleared_at'),
    /** When the request email went, or was passed over. */
    emailSentAt: time('email_sent_at'),
  },
  (t) => [
    uniqueIndex('notifications_one_shot').on(t.userId, t.kind, t.subjectId),
    index('notifications_subject').on(t.subjectId),
    index('notifications_user_created').on(t.userId, t.createdAt),
    index('notifications_created').on(t.createdAt),
  ],
);

/** Each send of a notification to one phone, to show it or clear it. */
export const pushDeliveries = sqliteTable(
  'push_deliveries',
  {
    id: uuid('id').primaryKey(),
    notificationId: text('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    deviceId: text('device_id')
      .notNull()
      .references(() => pushDevices.id, { onDelete: 'cascade' }),
    action: text('action').$type<'show' | 'clear'>().notNull(),
    attempts: integer('attempts').notNull(),
    nextAttemptAt: time('next_attempt_at').notNull(),
    finishedAt: time('finished_at'),
    outcome: text('outcome'),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    check('push_deliveries_action', sql`${t.action} in ('show', 'clear')`),
    index('push_deliveries_due').on(t.finishedAt, t.nextAttemptAt),
    index('push_deliveries_notification').on(t.notificationId),
    index('push_deliveries_device').on(t.deviceId),
  ],
);

/** Assistants' webhook subscriptions to a status. */
export const mcpSubscriptions = sqliteTable(
  'mcp_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    eventName: text('event_name').$type<McpEventName>().notNull(),
    resourceId: text('resource_id').notNull(),
    permissionId: text('permission_id'),
    callbackUrl: text('callback_url').notNull(),
    secret: text('secret').notNull(),
    verifiedAt: time('verified_at').notNull(),
    expiresAt: time('expires_at').notNull(),
    stoppedAt: time('stopped_at'),
    observedStatus: text('observed_status'),
    checkedAt: time('checked_at').notNull(),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    index('mcp_subscriptions_credential').on(t.userId, t.clientId),
    index('mcp_subscriptions_resource').on(t.resourceId),
    index('mcp_subscriptions_permission').on(t.permissionId),
    index('mcp_subscriptions_checked').on(t.checkedAt),
  ],
);

/**
 * Questions one person's agent asks another person's agents (D259): the
 * question sealed by the vault, waiting for its owner, then sent to their
 * agents that take questions.
 */
export const agentQuestions = sqliteTable(
  'agent_questions',
  {
    id: text('id').primaryKey(),
    askerId: text('asker_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    askerClientId: text('asker_client_id').notNull(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    agent: text('agent'),
    question: text('question').notNull(),
    digest: text('digest').notNull(),
    recipients: text('recipients', { mode: 'json' }).$type<string[]>().notNull(),
    status: text('status').$type<StoredQuestionStatus>().notNull(),
    expiresAt: time('expires_at').notNull(),
    decidedAt: time('decided_at'),
    answeredAt: time('answered_at'),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    index('agent_questions_owner').on(t.ownerId, t.status),
    index('agent_questions_asker').on(t.askerId, t.digest),
    index('agent_questions_expires').on(t.expiresAt),
  ],
);

/** Each of the owner's agents' answer to a question sent to it, sealed by the vault. */
export const questionAnswers = sqliteTable(
  'question_answers',
  {
    questionId: text('question_id')
      .notNull()
      .references(() => agentQuestions.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    answer: text('answer').notNull(),
    answeredAt: time('answered_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.questionId, t.clientId] })],
);

/** Events waiting to reach a subscription's webhook. */
export const mcpDeliveries = sqliteTable(
  'mcp_deliveries',
  {
    id: text('id').primaryKey(),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => mcpSubscriptions.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    attempts: integer('attempts').notNull(),
    nextAttemptAt: time('next_attempt_at').notNull(),
    finishedAt: time('finished_at'),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    index('mcp_deliveries_due').on(t.finishedAt, t.nextAttemptAt),
    index('mcp_deliveries_subscription').on(t.subscriptionId),
  ],
);

/** Small named values the server keeps for itself (wrapped data key, admin settings). */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: time('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
});

/** Invitations to create an account; only a hash of each link's token is kept. */
export const invites = sqliteTable(
  'invites',
  {
    id: uuid('id').primaryKey(),
    /** Lowercase; one pending invite per address. */
    email: text('email').notNull(),
    /** `admin` or `member`. */
    role: text('role').notNull(),
    tokenHash: text('token_hash').notNull(),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: time('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [uniqueIndex('invites_email').on(t.email), uniqueIndex('invites_token').on(t.tokenHash)],
);

/** Attempt counters for rate limits, one row per key, for its current window. */
export const rateLimits = sqliteTable('rate_limits', {
  key: text('key').primaryKey(),
  /** Milliseconds since the epoch. */
  windowStart: integer('window_start').notNull(),
  count: integer('count').notNull(),
  /** How long its window lasts; the row is swept once it ends. A day for rows kept before it was stored. */
  windowSeconds: integer('window_seconds').notNull().default(86400),
});

/**
 * The audit trail: every state change that
 * is not a read, with policy metadata only. Append-only: migration 0013 adds
 * triggers that refuse updates and deletes, and nothing references a user or
 * row, so an event outlives what it names.
 */
export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    occurredAt: time('occurred_at').notNull(),
    /** `user`, `system` or `admin`. */
    actorType: text('actor_type').$type<AuditActorType>().notNull(),
    actorId: text('actor_id'),
    /** A dotted name, such as `permission.narrowed`. */
    action: text('action').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id'),
    before: text('before', { mode: 'json' }).$type<Record<string, unknown>>(),
    after: text('after', { mode: 'json' }).$type<Record<string, unknown>>(),
    traceId: text('trace_id'),
    ipHash: text('ip_hash'),
  },
  (t) => [
    check('audit_events_actor_type_valid', sql`${t.actorType} in ('user', 'system', 'admin')`),
    index('audit_events_subject').on(t.subjectType, t.subjectId, t.occurredAt),
    index('audit_events_actor_id_occurred_at').on(t.actorId, t.occurredAt),
    index('audit_events_action_occurred_at').on(t.action, t.occurredAt),
  ],
);

/** Access-log rows and audit events kept until the storage can record them (D245). */
export const eventOutbox = sqliteTable(
  'event_outbox',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<'access' | 'audit'>().notNull(),
    row: text('row', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    dueAt: time('due_at').notNull(),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    check('event_outbox_kind_valid', sql`${t.kind} in ('access', 'audit')`),
    index('event_outbox_due').on(t.dueAt),
  ],
);

/** Staged attachment uploads for writes such as `send_email` (D271). */
export const attachmentUploads = sqliteTable(
  'attachment_uploads',
  {
    id: uuid('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    filename: text('filename').notNull(),
    mediaType: text('media_type').notNull(),
    expectedBytes: integer('expected_bytes').notNull(),
    sizeBytes: integer('size_bytes'),
    sha256: text('sha256'),
    status: text('status').$type<AttachmentUploadStatus>().notNull().default('pending'),
    actionId: text('action_id').references(() => templateExecutions.id, { onDelete: 'set null' }),
    expiresAt: time('expires_at').notNull(),
    createdAt: time('created_at').notNull(),
  },
  (t) => [
    check('attachment_uploads_status_valid', sql`${t.status} in ('pending', 'ready', 'attached')`),
    index('attachment_uploads_owner').on(t.ownerId, t.status, t.expiresAt),
    index('attachment_uploads_action').on(t.actionId),
    index('attachment_uploads_expires').on(t.expiresAt),
  ],
);

/** Vault-sealed byte chunks for staged uploads when no external `BlobStore` is set (D271). */
export const attachmentUploadChunks = sqliteTable(
  'attachment_upload_chunks',
  {
    uploadId: text('upload_id')
      .notNull()
      .references(() => attachmentUploads.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    sealed: text('sealed').notNull(),
  },
  (t) => [primaryKey({ columns: [t.uploadId, t.seq] })],
);

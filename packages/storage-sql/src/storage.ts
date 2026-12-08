import { storageOf, type AuthDatabase, type Storage } from '@embassys/storage';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { isSqlWrite } from './atomic.ts';
import type { SqlDatabase, SqlSchema } from './database.ts';
import type { SqlDialect } from './dialect.ts';
import { createAuditStores } from './stores/access-log.ts';
import { createAccountStore } from './stores/accounts.ts';
import { createCleanupStore } from './stores/cleanup.ts';
import { createConnectionStore } from './stores/connections.ts';
import { createDeviceStores } from './stores/devices.ts';
import { createExecutionStores } from './stores/executions.ts';
import { createIdentityStores } from './stores/identity.ts';
import { createKeyStore } from './stores/keys.ts';
import { createPermissionStore } from './stores/permissions.ts';
import { createServerStores } from './stores/server.ts';
import { createSocialStores } from './stores/social.ts';

export interface SqlStorageOptions {
  /**
   * The clock for every time the storage writes or compares on its own (when
   * a row was made or changed, nonce and username expiry); injectable for
   * tests. Operations given a time use that one.
   */
  now?: () => Date;
}

/**
 * `Storage` on a SQL database through Drizzle: `db` over `schema`, in
 * `dialect`. The caller owns the database client and its lifetime.
 *
 * Every operation is one statement, a few that need no transaction, or a
 * few run as one through the dialect (`together`: a batch on D1, which has no
 * interactive transactions, a transaction on Postgres); see `@embassys/storage`
 * and `./atomic.ts`.
 */
export function createSqlStorage(
  db: SqlDatabase,
  schema: SqlSchema,
  dialect: SqlDialect,
  options: SqlStorageOptions = {},
): Storage {
  const ctx = { db, schema, dialect, now: options.now ?? (() => new Date()) };
  const connections = createConnectionStore(ctx);
  const { accessLog, audit, auditWrites, eventOutbox } = createAuditStores(ctx);
  const { nonces, reservedUsernames, remoteAssistants, assistantCredentials, agentKeys } =
    createIdentityStores(ctx);
  const keys = createKeyStore(ctx);
  const { pushDevices, deviceAsks, pushDeliveries, pushQueue } = createDeviceStores(ctx);
  const { contactPreferences, peerKeys, blocks, nicknames, shareLinks } = createSocialStores(ctx);
  const {
    settings,
    invites,
    rateLimits,
    notifications,
    mcpSubscriptions,
    mcpDeliveries,
    mcpQueue,
    questions,
  } = createServerStores(ctx);
  const { permissions, permissionWrites } = createPermissionStore(ctx);
  const { actions, actionWrites, executions, attachmentUploads } = createExecutionStores(ctx);
  const accounts = createAccountStore(ctx);
  const cleanup = createCleanupStore(ctx, { pushQueue, mcpQueue });

  return storageOf({
    // Better Auth's own handle, opaque outside `@embassys/auth` (D118).
    auth: drizzleAdapter(db, { provider: dialect.authProvider, schema }) as unknown as AuthDatabase,
    accounts,
    system: {
      connections,
      accessLog,
      nonces,
      reservedUsernames,
      remoteAssistants,
      assistantCredentials,
      agentKeys,
      keys,
      pushDevices,
      deviceAsks,
      notifications,
      pushDeliveries,
      mcpSubscriptions,
      mcpDeliveries,
      questions,
      nicknames,
      shareLinks,
      settings,
      invites,
      rateLimits,
      permissions,
      actions,
      executions,
      audit,
      eventOutbox,
      cleanup,
      contactPreferences,
      blocks,
      peerKeys,
      attachmentUploads,
    },
    async atomic(build) {
      const built = build({
        permissions: permissionWrites,
        actions: actionWrites,
        audit: auditWrites,
      });
      if (!built.every(isSqlWrite)) throw new Error('atomic runs only the writes it builds');
      return (await dialect.together(db, [...built])) as never;
    },
  });
}

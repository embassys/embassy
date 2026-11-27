/** An in-memory Postgres (PGlite) with every migration applied, for tests. */
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { StorageHarness } from '@embassys/storage/contract';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { PostgresDatabase } from '../src/index.ts';
import { appRoleStatements, scramVerifier } from '../src/roles.ts';
import * as schema from '../src/schema/index.ts';
import { postgresStorage } from '../src/storage.ts';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

export async function testDatabase(): Promise<{
  db: PostgresDatabase;
  close: () => Promise<void>;
}> {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder });
  return { db, close: () => client.close() };
}

/**
 * A fresh in-memory database behind the `Storage` interface. With `role`, the
 * migrations are applied as the owner, the server's own role is prepared as
 * on hosts that run it so (D63), and every query after that runs as that role.
 */
export async function testStorage(
  options: { role?: string } = {},
): Promise<StorageHarness & { db: PostgresDatabase }> {
  const { db, close } = await testDatabase();
  const { role } = options;
  if (role) {
    const verifier = await scramVerifier('test-password-0123456789');
    for (const statement of appRoleStatements({ role, verifier, database: 'postgres' }))
      await db.execute(sql.raw(statement));
    await db.execute(sql.raw(`set role ${role}`));
  }
  let now = new Date();
  return {
    db,
    storage: postgresStorage(db, { now: () => now }),
    setNow: (at) => {
      now = at;
    },
    addUser: async (id, email, fields = {}) => {
      await db.insert(schema.user).values({ id, email, name: email, ...fields });
    },
    addClient: async (clientId, name, createdAt, redirectUris = [], softwareId = null) => {
      await db
        .insert(schema.oauthClient)
        .values({ id: crypto.randomUUID(), clientId, name, redirectUris, createdAt, softwareId });
    },
    addSignIn: async (userId, providerId, accountId) => {
      const at = new Date();
      await db.insert(schema.account).values({
        id: crypto.randomUUID(),
        userId,
        providerId,
        accountId,
        createdAt: at,
        updatedAt: at,
      });
    },
    addPasskey: async (userId) => {
      const credentialID = crypto.randomUUID();
      await db.insert(schema.passkey).values({
        id: crypto.randomUUID(),
        userId,
        publicKey: 'public-key',
        credentialID,
        counter: 0,
        deviceType: 'multiDevice',
        backedUp: true,
        createdAt: new Date(),
      });
      return credentialID;
    },
    removePasskey: async (credentialId) => {
      await db.delete(schema.passkey).where(eq(schema.passkey.credentialID, credentialId));
    },
    deleteUser: async (id) => {
      await db.delete(schema.user).where(eq(schema.user.id, id));
    },
    reset: async () => {
      // Emptying the tables is the owner's to do.
      if (role) await db.execute(sql`reset role`);
      await db.execute(
        sql`truncate "user", used_nonces, reserved_usernames, oauth_client, settings, invites, rate_limits, audit_events, contact_preferences, event_outbox cascade`,
      );
      if (role) await db.execute(sql.raw(`set role ${role}`));
    },
    close,
  };
}

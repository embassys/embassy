import { applyD1Migrations, env, type D1Migration } from 'cloudflare:test';
import { storageContract } from '@embassys/storage/contract';
import { sql } from 'drizzle-orm';
import { createDatabase, d1Storage, schema } from '../src/index.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

storageContract('d1', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const db = createDatabase(env.DB);
  let now = new Date();
  return {
    storage: d1Storage(db, { now: () => now }),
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
      await db.delete(schema.passkey).where(sql`${schema.passkey.credentialID} = ${credentialId}`);
    },
    deleteUser: async (id) => {
      await db.delete(schema.user).where(sql`${schema.user.id} = ${id}`);
    },
    reset: async () => {
      // Deleting owners cascades to everything they own.
      await db.delete(schema.user);
      await db.delete(schema.oauthClient);
      await db.delete(schema.usedNonces);
      await db.delete(schema.reservedUsernames);
      await db.delete(schema.settings);
      await db.delete(schema.invites);
      await db.delete(schema.rateLimits);
      await db.delete(schema.contactPreferences);
    },
    close: async () => {},
  };
});

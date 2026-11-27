/**
 * The configuration Better Auth's CLI reads to write its tables into
 * `src/schema/auth.ts`. Run `pnpm --filter @embassys/storage-postgres auth-schema`
 * after changing auth plugins or upgrading Better Auth, then `generate` a migration.
 */
import { betterAuthFor } from '@embassys/auth/schema';
import postgres from 'postgres';
import { createDatabase } from '../src/index.ts';
import { postgresStorage } from '../src/storage.ts';

// Named by its type, so the declarations need not spell out what the
// plugins return.
export const auth: ReturnType<typeof betterAuthFor> = betterAuthFor({
  publicUrl: 'https://embassy.invalid',
  secret: 'schema-generation-only-schema-generation-only',
  // postgres.js connects lazily; generation never queries.
  storage: postgresStorage(createDatabase(postgres('postgres://schema@localhost/schema'))),
  fetchClientMetadata: () => Promise.reject(new Error('not used')),
});

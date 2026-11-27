/**
 * The configuration Better Auth's CLI reads to write its tables into
 * `src/schema/auth.ts`. Run `pnpm --filter @embassys/storage-d1 auth-schema`
 * after changing auth plugins or upgrading Better Auth, then `generate` a migration.
 */
import { betterAuthFor } from '@embassys/auth/schema';
import { createDatabase } from '../src/index.ts';
import { d1Storage } from '../src/storage.ts';

// Named by its type, so the declarations need not spell out what the
// plugins return.
export const auth: ReturnType<typeof betterAuthFor> = betterAuthFor({
  publicUrl: 'https://embassy.invalid',
  secret: 'schema-generation-only-schema-generation-only',
  // Generation never queries, so no real D1 binding is needed.
  storage: d1Storage(createDatabase({} as never)),
  fetchClientMetadata: () => Promise.reject(new Error('not used')),
});

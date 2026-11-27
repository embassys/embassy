/**
 * Applies the migrations in `../drizzle` to the database the environment names
 * (see `../src/env.ts`), over a direct connection when the host offers one.
 * Already applied migrations are skipped, so it runs on every deploy. Adapters
 * run it from their build:
 *
 *   node packages/storage-postgres/scripts/migrate.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { databaseUrls, NO_DATABASE } from '../src/env.ts';
import { migratePostgres } from '../src/migrate.ts';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

const { direct } = databaseUrls(process.env);
if (!direct) {
  console.error(NO_DATABASE);
  process.exit(1);
}

await migratePostgres(direct, migrationsFolder, {
  readFile: (path) => readFileSync(path, 'utf8'),
});
console.log('Database migrations applied.');

/**
 * Puts the shared Postgres migrations where Netlify's deploy uploads them from:
 * `.netlify/internal/db/migrations/<name>/migration.sql` in the repository root.
 * Netlify's build copies them there itself, but into the site's package path
 * when it has one, and the deploy button gives a site in a workspace the first
 * workspace package's path; the deploy then uploads no migrations and the
 * function finds no tables. The names are the ones Netlify's own copy uses, so
 * either copy records the same migrations. The build command runs it:
 *
 *   node scripts/migrations.ts <repository root>
 */
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(
  new URL('../../../packages/storage-postgres/drizzle', import.meta.url),
);
const root = process.argv[2];
if (!root) {
  console.error('Usage: node scripts/migrations.ts <repository root>');
  process.exit(1);
}
const target = join(root, '.netlify/internal/db/migrations');

await rm(target, { recursive: true, force: true });
// Only the numbered files, as Netlify takes them; drizzle's meta/ stays behind.
const names = (await readdir(source)).filter((name) => /^\d+_[a-z0-9_-]+\.sql$/.test(name)).sort();
for (const name of names) {
  const folder = join(target, name.replace(/\.sql$/, ''));
  await mkdir(folder, { recursive: true });
  await copyFile(join(source, name), join(folder, 'migration.sql'));
}
console.log(`${names.length} migrations staged for Netlify.`);

/**
 * The build's copy of the migrations for Netlify's deploy: every numbered
 * migration in Netlify's layout at the repository root, and nothing left over
 * from an earlier build.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, test } from 'vite-plus/test';

const script = fileURLToPath(new URL('../scripts/migrations.ts', import.meta.url));
const drizzle = fileURLToPath(
  new URL('../../../packages/storage-postgres/drizzle', import.meta.url),
);

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test('stages every numbered migration where the deploy uploads them', async () => {
  root = await mkdtemp(join(tmpdir(), 'embassy-netlify-'));
  const target = join(root, '.netlify/internal/db/migrations');
  await mkdir(join(target, '9999_stale'), { recursive: true });
  await writeFile(join(target, '9999_stale/migration.sql'), 'select 1;');

  await promisify(execFile)(process.execPath, [script, root]);

  const expected = (await readdir(drizzle))
    .filter((name) => name.endsWith('.sql'))
    .map((name) => name.replace(/\.sql$/, ''))
    .sort();
  expect(expected[0]).toBe('0000_init');
  expect((await readdir(target)).sort()).toEqual(expected);
  expect(await readFile(join(target, '0000_init/migration.sql'), 'utf8')).toBe(
    await readFile(join(drizzle, '0000_init.sql'), 'utf8'),
  );
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { databaseUrls, migratePostgres, NO_DATABASE } from '@embassys/server/postgres';
import { migrationsUrl } from '@embassys/server/postgres/migrations';
import { build } from 'esbuild';
import { githubRepository } from '@embassys/server';
import { writeFile as save } from 'node:fs/promises';

const repo =
  process.env.VERCEL_GIT_REPO_OWNER &&
  githubRepository(process.env.VERCEL_GIT_REPO_OWNER + '/' + process.env.VERCEL_GIT_REPO_SLUG);
const output = '.vercel/output';
const dir = output + '/functions/index.func';
await build({
  entryPoints: ['index.ts'],
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: dir + '/index.mjs',
  bundle: true,
  define: { __EMBASSY_COPY__: JSON.stringify(repo ?? null) },
  banner: {
    js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);",
  },
});
await save(
  dir + '/.vc-config.json',
  JSON.stringify({
    runtime: 'nodejs24.x',
    handler: 'index.mjs',
    launcherType: 'Nodejs',
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
  }),
);
await save(
  output + '/config.json',
  JSON.stringify({ version: 3, routes: [{ src: '/(.*)', dest: '/index' }] }),
);
if (process.env.VERCEL_ENV === 'production') {
  const { direct } = databaseUrls(process.env);
  if (!direct) throw new Error(NO_DATABASE);
  await migratePostgres(direct, fileURLToPath(migrationsUrl), {
    readFile: (path) => readFileSync(path, 'utf8'),
  });
}

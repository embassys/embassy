import { cp, writeFile } from 'node:fs/promises';
import { migrationsUrl } from '@embassys/server/postgres/migrations';
import { build } from 'esbuild';

await build({
  entryPoints: ['index.ts'],
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: 'dist/index.js',
  bundle: true,
  banner: {
    js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);",
  },
});
await cp(migrationsUrl, 'dist/drizzle', { recursive: true });
await writeFile('dist/package.json', JSON.stringify({ type: 'module' }));

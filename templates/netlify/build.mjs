import { mkdir, writeFile } from 'node:fs/promises';
import { githubRepository } from '@embassys/server';
import { build } from 'esbuild';

const dir = 'dist/functions/embassy';
await build({
  entryPoints: ['index.ts'],
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: dir + '/server.mjs',
  bundle: true,
  define: { __EMBASSY_COPY__: JSON.stringify(githubRepository(process.env.REPOSITORY_URL)) },
  banner: {
    js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);",
  },
});
await writeFile(
  dir + '/embassy.mjs',
  "export {default} from './server.mjs';\nexport const config={path:['/','/*']};\n",
);
await mkdir('dist/public', { recursive: true });
await writeFile('dist/public/embassy.txt', 'Embassy runs in a Netlify function.\n');

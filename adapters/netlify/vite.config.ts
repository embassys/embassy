import { mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';
import { copyRepository } from '../../scripts/copy-repository.ts';

// What the root netlify.toml deploys: one function, `embassy`, bundled with
// every dependency and serving every path, and a folder of static files that
// holds only a note: the function answers every path before static files.
const dist = fileURLToPath(new URL('dist', import.meta.url));
const functionDir = `${dist}/functions/embassy`;

// Netlify reads the function's path from its entry file, so the entry is
// written by hand around the bundle.
const entry = `export { default } from './server.mjs';
export const config = { path: ['/', '/*'] };
`;

const note = 'Every path on this site is served by the embassy function.\n';

export default defineConfig({
  // The copy this is built from, for the admin page's Update now button (D179).
  define: { __EMBASSY_COPY__: JSON.stringify(copyRepository(process.env.REPOSITORY_URL)) },
  build: {
    ssr: 'src/index.ts',
    outDir: functionDir,
    emptyOutDir: true,
    target: 'node24',
    sourcemap: false,
    rolldownOptions: { output: { entryFileNames: 'server.mjs', codeSplitting: false } },
  },
  ssr: { target: 'node', noExternal: true },
  plugins: [
    {
      name: 'netlify-output',
      apply: 'build',
      async buildStart() {
        await rm(dist, { recursive: true, force: true });
      },
      async closeBundle() {
        await writeFile(`${functionDir}/embassy.mjs`, entry);
        await mkdir(`${dist}/public`, { recursive: true });
        // Netlify's CLI uploads nothing else, the database migrations included, when this folder is empty.
        await writeFile(`${dist}/public/embassy.txt`, note);
      },
    },
  ],
  test: {
    name: 'netlify',
    include: ['tests/**/*.test.ts'],
    // The whole sign-in and MCP flow runs on an in-memory Postgres.
    testTimeout: 30_000,
  },
});

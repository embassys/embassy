import { mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';
import { copyRepository } from '../../scripts/copy-repository.ts';

// Vercel's Build Output API, at the repository root where Vercel looks for it:
// one Node function, `index`, bundled with every dependency, serving every path.
const output = fileURLToPath(new URL('../../.vercel/output', import.meta.url));
const functionDir = `${output}/functions/index.func`;

const functionConfig = {
  runtime: 'nodejs24.x',
  handler: 'index.mjs',
  launcherType: 'Nodejs',
  shouldAddHelpers: false,
  supportsResponseStreaming: true,
};

const routes = {
  version: 3,
  routes: [{ src: '/(.*)', dest: '/index' }],
};

export default defineConfig({
  // The copy this is built from, for the admin page's Update now button (D179).
  define: {
    __EMBASSY_COPY__: JSON.stringify(
      copyRepository(
        process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG
          ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}`
          : undefined,
      ),
    ),
  },
  build: {
    ssr: 'src/index.ts',
    outDir: functionDir,
    emptyOutDir: true,
    target: 'node24',
    sourcemap: false,
    rolldownOptions: { output: { entryFileNames: 'index.mjs', codeSplitting: false } },
  },
  ssr: { target: 'node', noExternal: true },
  plugins: [
    {
      name: 'vercel-build-output',
      apply: 'build',
      async buildStart() {
        await rm(output, { recursive: true, force: true });
      },
      async closeBundle() {
        await mkdir(functionDir, { recursive: true });
        await writeFile(`${functionDir}/.vc-config.json`, JSON.stringify(functionConfig, null, 2));
        await writeFile(`${output}/config.json`, JSON.stringify(routes, null, 2));
      },
    },
  ],
  test: {
    name: 'vercel',
    include: ['tests/**/*.test.ts'],
    // The whole sign-in and MCP flow runs on an in-memory Postgres.
    testTimeout: 30_000,
  },
});

import { cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';

// `dist/server.mjs`, bundled with every dependency, and the Postgres
// migrations beside it in `dist/drizzle`, where `startPostgresEmbassy` looks.
const dist = fileURLToPath(new URL('dist', import.meta.url));
const migrations = fileURLToPath(
  new URL('../../packages/storage-postgres/drizzle', import.meta.url),
);

export default defineConfig({
  build: {
    ssr: 'src/server.ts',
    outDir: dist,
    emptyOutDir: true,
    target: 'node24',
    sourcemap: false,
    rolldownOptions: { output: { entryFileNames: 'server.mjs', codeSplitting: false } },
  },
  ssr: { target: 'node', noExternal: true },
  plugins: [
    {
      name: 'node-output',
      apply: 'build',
      async buildStart() {
        await rm(dist, { recursive: true, force: true });
      },
      async closeBundle() {
        await cp(migrations, `${dist}/drizzle`, { recursive: true });
      },
    },
  ],
  test: {
    name: 'example-custom-host',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});

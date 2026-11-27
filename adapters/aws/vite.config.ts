import { cp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';

// What the Lambda Web Function runs: `dist/index.js`, bundled with every
// dependency, a `package.json` that makes it an ES module, and the Postgres
// migrations in `dist/drizzle`. The stack's build zips `dist` and uploads it.
const dist = fileURLToPath(new URL('dist', import.meta.url));
const migrations = fileURLToPath(
  new URL('../../packages/storage-postgres/drizzle', import.meta.url),
);

export default defineConfig({
  build: {
    ssr: 'src/index.ts',
    outDir: dist,
    emptyOutDir: true,
    target: 'node24',
    sourcemap: false,
    rolldownOptions: { output: { entryFileNames: 'index.js', codeSplitting: false } },
  },
  ssr: { target: 'node', noExternal: true },
  plugins: [
    {
      name: 'aws-output',
      apply: 'build',
      async buildStart() {
        await rm(dist, { recursive: true, force: true });
      },
      async closeBundle() {
        await writeFile(`${dist}/package.json`, '{ "type": "module" }\n');
        await cp(migrations, `${dist}/drizzle`, { recursive: true });
      },
    },
  ],
  test: {
    name: 'aws',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});

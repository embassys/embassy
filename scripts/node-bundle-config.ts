import { cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';

export interface NodeBundleConfigOptions {
  /** Adapter/test project name. */
  name: string;
  /** Entry source file (default `'src/index.ts'`). */
  entry?: string;
  /** Output folder for the bundle. */
  outDir: string;
  /** Output entry file name (default `'server.mjs'`). */
  fileName?: string;
  /** Folder to clean before building (defaults to `outDir`). */
  cleanDir?: string;
  /** Copy `@embassys/storage-postgres` migrations into `<outDir>/drizzle`. */
  copyMigrations?: boolean;
  /** Optional Vite `define` replacements. */
  define?: Record<string, string>;
  /** Extra work after bundling finishes. */
  afterBundle?: () => Promise<void>;
}

const migrations = fileURLToPath(new URL('../packages/storage-postgres/drizzle', import.meta.url));

/** Shared Vite+ config for Node single-file SSR bundles (adapters and example hosts). */
export function nodeBundleConfig(options: NodeBundleConfigOptions) {
  const {
    name,
    entry = 'src/index.ts',
    outDir,
    fileName = 'server.mjs',
    cleanDir = outDir,
    copyMigrations = false,
    define,
    afterBundle,
  } = options;
  return defineConfig({
    ...(define ? { define } : {}),
    build: {
      ssr: entry,
      outDir,
      emptyOutDir: true,
      target: 'node24',
      sourcemap: false,
      rolldownOptions: { output: { entryFileNames: fileName, codeSplitting: false } },
    },
    ssr: { target: 'node', noExternal: true },
    plugins: [
      {
        name: `${name}-output`,
        apply: 'build',
        async buildStart() {
          await rm(cleanDir, { recursive: true, force: true });
        },
        async closeBundle() {
          if (copyMigrations) await cp(migrations, `${outDir}/drizzle`, { recursive: true });
          if (afterBundle) await afterBundle();
        },
      },
    ],
    test: {
      name,
      include: ['tests/**/*.test.ts'],
      // The whole sign-in and MCP flow runs on an in-memory Postgres.
      testTimeout: 30_000,
    },
  });
}

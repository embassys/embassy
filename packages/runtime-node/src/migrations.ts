import { fileURLToPath } from 'node:url';

/**
 * The Postgres migrations an adapter's build copies next to its bundle, in
 * `drizzle/` (each adapter's `vite.config.ts`). Bundled, `import.meta.url` is
 * the bundle's own file.
 */
export function bundledMigrations(): string {
  return fileURLToPath(new URL('./drizzle', import.meta.url));
}

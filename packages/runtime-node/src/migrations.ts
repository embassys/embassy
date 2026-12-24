import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The Postgres migrations an adapter's build copies next to its bundle, in
 * `drizzle/` (each adapter's `vite.config.ts`). Bundled, `import.meta.url` is
 * the bundle's own file.
 */
export function bundledMigrations(): string {
  const local = new URL('./drizzle/', import.meta.url);
  return fileURLToPath(existsSync(local) ? local : new URL('../drizzle/', import.meta.url));
}

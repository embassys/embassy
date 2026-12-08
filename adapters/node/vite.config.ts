import { fileURLToPath } from 'node:url';
import { nodeBundleConfig } from '../../scripts/node-bundle-config.ts';

// What the Docker image runs: `dist/server.mjs`, bundled with every
// dependency, and the Postgres migrations beside it in `dist/drizzle`.
export default nodeBundleConfig({
  name: 'node',
  outDir: fileURLToPath(new URL('dist', import.meta.url)),
  copyMigrations: true,
});

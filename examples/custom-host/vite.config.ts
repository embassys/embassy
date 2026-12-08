import { fileURLToPath } from 'node:url';
import { nodeBundleConfig } from '../../scripts/node-bundle-config.ts';

// `dist/server.mjs`, bundled with every dependency, and the Postgres
// migrations beside it in `dist/drizzle`, where `startPostgresEmbassy` looks.
export default nodeBundleConfig({
  name: 'example-custom-host',
  entry: 'src/server.ts',
  outDir: fileURLToPath(new URL('dist', import.meta.url)),
  copyMigrations: true,
});

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { nodeBundleConfig } from '../../scripts/node-bundle-config.ts';

// What the Lambda Web Function runs: `dist/index.js`, bundled with every
// dependency, a `package.json` that makes it an ES module, and the Postgres
// migrations in `dist/drizzle`. The stack's build zips `dist` and uploads it.
const dist = fileURLToPath(new URL('dist', import.meta.url));

export default nodeBundleConfig({
  name: 'aws',
  outDir: dist,
  fileName: 'index.js',
  copyMigrations: true,
  async afterBundle() {
    await writeFile(`${dist}/package.json`, '{ "type": "module" }\n');
  },
});

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { copyRepository } from '../../scripts/copy-repository.ts';
import { nodeBundleConfig } from '../../scripts/node-bundle-config.ts';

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

export default nodeBundleConfig({
  name: 'vercel',
  outDir: functionDir,
  cleanDir: output,
  fileName: 'index.mjs',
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
  async afterBundle() {
    await mkdir(functionDir, { recursive: true });
    await writeFile(`${functionDir}/.vc-config.json`, JSON.stringify(functionConfig, null, 2));
    await writeFile(`${output}/config.json`, JSON.stringify(routes, null, 2));
  },
});

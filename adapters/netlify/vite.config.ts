import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { copyRepository } from '../../scripts/copy-repository.ts';
import { nodeBundleConfig } from '../../scripts/node-bundle-config.ts';

// What the root netlify.toml deploys: one function, `embassy`, bundled with
// every dependency and serving every path, and a folder of static files that
// holds only a note: the function answers every path before static files.
const dist = fileURLToPath(new URL('dist', import.meta.url));
const functionDir = `${dist}/functions/embassy`;

// Netlify reads the function's path from its entry file, so the entry is
// written by hand around the bundle.
const entry = `export { default } from './server.mjs';
export const config = { path: ['/', '/*'] };
`;

const note = 'Every path on this site is served by the embassy function.\n';

export default nodeBundleConfig({
  name: 'netlify',
  outDir: functionDir,
  cleanDir: dist,
  // The copy this is built from, for the admin page's Update now button (D179).
  define: { __EMBASSY_COPY__: JSON.stringify(copyRepository(process.env.REPOSITORY_URL)) },
  async afterBundle() {
    await writeFile(`${functionDir}/embassy.mjs`, entry);
    await mkdir(`${dist}/public`, { recursive: true });
    // Netlify's CLI uploads nothing else, the database migrations included, when this folder is empty.
    await writeFile(`${dist}/public/embassy.txt`, note);
  },
});

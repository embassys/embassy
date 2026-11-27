/**
 * Imports, in plain Node, every subpath each installed Embassy package
 * exports, except the web app's source that only a deployment's own web
 * build compiles (`@embassys/web/app`, `@embassys/web/router`).
 */
import { readdir, readFile } from 'node:fs/promises';

interface Manifest {
  name: string;
  exports: Record<string, string | { types: string; import: string }>;
}

const installed = new URL('./node_modules/@embassys/', import.meta.url);
let count = 0;
for (const folder of await readdir(installed)) {
  const manifest = JSON.parse(
    await readFile(new URL(`${folder}/package.json`, installed), 'utf8'),
  ) as Manifest;
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    // A file shipped as it is (package.json, tokens.json), or source a build compiles.
    if (typeof target === 'string' || !target.import.startsWith('./dist/')) continue;
    const specifier = manifest.name + subpath.slice(1);
    const module = (await import(specifier)) as Record<string, unknown>;
    // Only the contracts are types alone.
    if (Object.keys(module).length === 0 && manifest.name !== '@embassys/contracts')
      throw new Error(`${specifier} exports nothing`);
    count += 1;
  }
}
console.log(`imported ${count} entries of the installed packages`);

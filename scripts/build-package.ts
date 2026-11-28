/**
 * Builds one public package for installing outside this workspace: its
 * entries as JavaScript with declarations in `dist/`, and the license beside
 * them. Run from the package's folder, as its `prepack` script does when
 * `pnpm pack` (or `scripts/pack.sh`) packs it.
 *
 * In the workspace a package's `exports` name its TypeScript source, which
 * the tests, adapters and scripts run directly. `publishConfig.exports` names
 * what the packed manifest exports instead (pnpm writes it over `exports` when
 * packing): `{ types, import }` in `dist/`. Each such entry is built from the
 * source file the workspace's `exports` gives for the same subpath. An entry
 * whose `types` are in `dist/` but whose code is source (`@embassys/web/app`,
 * which a deployment's own web build compiles) has its declarations built only.
 *
 * Relative imports are bundled (JSON from `contracts/` included); every
 * package import stays an import, and one the manifest does not depend on
 * fails the build. See docs/tooling.md, "Packages outside the workspace".
 */
import { copyFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import { build } from 'vite-plus/pack';

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  exports?: Record<string, string>;
  publishConfig?: { exports?: Record<string, string | Record<string, string>> };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const ROOT = resolve(import.meta.dirname, '..');
const dir = resolve(process.argv[2] ?? process.cwd());
const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as Manifest;
if (manifest.private) throw new Error(`${manifest.name} is private: it is not packed`);
const published = manifest.publishConfig?.exports;
if (!published) throw new Error(`${manifest.name} has no publishConfig.exports`);
// Every public package carries the workspace's version, and publishes each subpath it exports.
const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as Manifest;
if (manifest.version !== version)
  throw new Error(`${manifest.name} is ${manifest.version}, the workspace ${version}`);
const subpaths = (exports: object = {}) =>
  Object.keys(exports)
    .filter((key) => key !== './package.json')
    .sort()
    .join(' ');
if (subpaths(manifest.exports) !== subpaths(published))
  throw new Error(`${manifest.name}: exports and publishConfig.exports name different subpaths`);

/** `./dist/catalog.js` → `catalog`. */
const distName = (path: string | undefined) =>
  /^\.\/dist\/(.+)\.(?:d\.ts|js)$/.exec(path ?? '')?.[1];

const code: Record<string, string> = {};
const typesOnly: Record<string, string> = {};
for (const [subpath, target] of Object.entries(published)) {
  if (typeof target === 'string') continue; // a file shipped as it is, such as tokens.json
  const name = distName(target.types);
  if (!name) throw new Error(`${manifest.name} ${subpath}: types must be in dist/`);
  const source = manifest.exports?.[subpath];
  if (!source) throw new Error(`${manifest.name} ${subpath}: no source in exports`);
  // An entry lists what it exports, so nothing is published by accident.
  if (/^export (type )?\* from/m.test(await readFile(join(dir, source), 'utf8')))
    throw new Error(`${manifest.name} ${subpath}: ${source} re-exports a whole module (export *)`);
  if (distName(target.import) === name) code[name] = source;
  else typesOnly[name] = source;
}

const allowed = [
  manifest.name,
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
];
const common = {
  cwd: dir,
  config: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
  report: false,
  logLevel: 'warn',
  failOnWarn: false,
  deps: { neverBundle: true, onlyImport: allowed },
} as const;

// Declarations are made from the entries and what they import, not from every
// file the package's tsconfig includes: TypeScript 7 writes a declaration
// beside any file outside the package that one of its tests imports by a
// relative path, which would leave the working tree changed. The config sits
// in the package's folder, which sets the declarations' root, for the build only.
const tsconfig = join(dir, 'tsconfig.pack.json');
const entries = [...Object.values(code), ...Object.values(typesOnly)];
await writeFile(
  tsconfig,
  JSON.stringify({ extends: './tsconfig.json', files: entries, include: [] }),
);
await rm(join(dir, 'dist'), { recursive: true, force: true });
try {
  if (Object.keys(code).length)
    await build({ ...common, entry: code, outDir: 'dist', dts: { tsconfig }, clean: false });
  if (Object.keys(typesOnly).length)
    await build({
      ...common,
      entry: typesOnly,
      outDir: 'dist',
      dts: { emitDtsOnly: true, tsconfig },
      clean: false,
    });
} finally {
  await rm(tsconfig, { force: true });
}
// The build checks the code's imports (`onlyImport`); the declarations' are checked here.
const packageOf = (specifier: string) =>
  specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!;
for (const file of await readdir(join(dir, 'dist'))) {
  if (!file.endsWith('.d.ts')) continue;
  const text = await readFile(join(dir, 'dist', file), 'utf8');
  const specifiers = text.matchAll(/(?:from\s+|import\s*\(\s*|types=)["']([^"'.][^"']*)["']/g);
  for (const [, specifier] of specifiers) {
    const name = packageOf(specifier!);
    if (specifier!.startsWith('node:') || builtinModules.includes(name)) continue;
    if (!allowed.includes(name) && !allowed.includes(`@types/${name}`))
      throw new Error(
        `dist/${file} imports ${specifier}, which ${manifest.name} does not depend on`,
      );
  }
}
await copyFile(join(ROOT, 'LICENSE'), join(dir, 'dist/LICENSE'));
console.log(`built ${manifest.name} into dist/`);

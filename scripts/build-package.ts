/** Assemble one npm distribution from private workspace packages. */
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { build } from 'vite-plus/pack';

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  exports?: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const ROOT = resolve(import.meta.dirname, '..');
const dir = resolve(process.argv[2]!);
await mkdir(dir, { recursive: true });
const read = async (path: string) =>
  JSON.parse(await readFile(join(ROOT, path, 'package.json'), 'utf8')) as Manifest;
const { version } = await read('.');
const catalogText = await readFile(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
const catalog = new Map(
  [...catalogText.matchAll(/^ {2}'?([^':]+)'?: (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim()]),
);
const dependencies: Record<string, string> = {};
const peerDependencies: Record<string, string> = {};
const code: Record<string, string> = {};
const published: Record<string, unknown> = { './package.json': './package.json' };
function entry(path: string, source: string) {
  const name = path === '.' ? 'index' : path.slice(2).replaceAll('/', '-');
  code[name] = source;
  published[path] = { types: './dist/' + name + '.d.ts', import: './dist/' + name + '.js' };
}
for (const [path, prefix] of Object.entries({
  'apps/server': '.',
  'packages/runtime-node': './node',
  'packages/storage': './storage',
  'packages/storage-postgres': './postgres',
  'packages/storage-d1': './d1',
})) {
  const pkg = await read(path);
  for (const [key, source] of Object.entries(pkg.exports ?? {})) {
    if (key === './package.json') continue;
    entry(prefix + key.slice(1), join(path, source));
  }
  for (const [section, target] of [
    [pkg.dependencies, dependencies],
    [pkg.peerDependencies, peerDependencies],
  ] as const) {
    for (const name of Object.keys(section ?? {})) {
      if (name.startsWith('@embassys/')) continue;
      const pinned = catalog.get(name);
      if (!pinned) throw new Error('Missing catalog entry for ' + name);
      target[name] = pinned;
    }
  }
}
entry('./cloudflare', 'adapters/cloudflare/src/index.ts');
const manifest = {
  name: '@embassys/server',
  version,
  type: 'module',
  license: 'Apache-2.0',
  description: 'Embassy server with Node, PostgreSQL and Cloudflare Workers with D1',
  repository: { type: 'git', url: 'git+https://github.com/embassys/embassy.git' },
  exports: published,
  dependencies,
  peerDependencies,
  peerDependenciesMeta: Object.fromEntries(
    Object.keys(peerDependencies).map((name) => [name, { optional: true }]),
  ),
  files: ['dist', 'drizzle', 'migrations/d1'],
};

// Private workspace packages are bundled into their public consumers so external
// installs never need unpublished @embassys/* packages from the registry.
// Recording their workspace paths lets `tsgo` emit declarations for them
// instead of treating symlinked `node_modules/@embassys/*` imports as external.
const privateWorkspace: RegExp[] = [];
const privatePaths: Record<string, string[]> = {};
for (const group of ['apps', 'packages']) {
  for (const name of await readdir(join(ROOT, group))) {
    const pkgDir = join(ROOT, group, name);
    try {
      const pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as Manifest;
      if (pkg.private === true && pkg.name.startsWith('@embassys/')) {
        const escaped = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        privateWorkspace.push(new RegExp(`^${escaped}(?:/.*)?$`));
        for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
          if (typeof target !== 'string' || subpath === './package.json') continue;
          const specifier = subpath === '.' ? pkg.name : `${pkg.name}${subpath.slice(1)}`;
          privatePaths[specifier] = [`./${relative(ROOT, join(pkgDir, target))}`];
        }
      }
    } catch {
      // Not a workspace package folder.
    }
  }
}

const allowed = [
  manifest.name,
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
];
const common = {
  cwd: ROOT,
  config: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
  report: false,
  logLevel: 'warn',
  failOnWarn: false,
  deps: {
    alwaysBundle: privateWorkspace,
    neverBundle: true,
    onlyImport: allowed,
  },
} as const;

// Declarations are generated from the entries and the workspace files they
// bundle, with tsconfig at the repository root so `tsgo`'s rootDir covers
// bundled private `@embassys/*` workspace packages without writing into the
// working tree. Each parallel build gets its own temporary tsconfig filename.
const tsconfig = join(ROOT, '.tsconfig.pack.' + process.pid + '.json');
await writeFile(
  tsconfig,
  JSON.stringify({
    extends: './tsconfig.base.json',
    compilerOptions: {
      paths: privatePaths,
      types: ['node', '@cloudflare/workers-types'],
      typeRoots: [
        './packages/runtime-node/node_modules/@types',
        './adapters/cloudflare/node_modules',
      ],
    },
    files: Object.values(code),
    include: [],
  }),
);
await rm(join(dir, 'dist'), { recursive: true, force: true });
try {
  if (Object.keys(code).length)
    await build({
      ...common,
      entry: code,
      outDir: join(dir, 'dist'),
      dts: { tsconfig },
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
await copyFile(join(ROOT, 'apps/server/README.md'), join(dir, 'README.md'));
await copyFile(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'));
await cp(join(ROOT, 'packages/storage-postgres/drizzle'), join(dir, 'drizzle'), {
  recursive: true,
});
await cp(join(ROOT, 'packages/storage-d1/drizzle'), join(dir, 'migrations/d1'), {
  recursive: true,
});
await writeFile(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

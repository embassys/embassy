/**
 * Checks that the public packages install and work outside this workspace,
 * as an integrator's project would use them: packs them (scripts/pack.sh)
 * into a throwaway folder outside the repository, installs the tarballs there
 * with plain `pnpm install` (every `@embassys/*` package, direct or not, from
 * its tarball), then, in that project (scripts/pack-check/):
 *
 * - imports every subpath each package exports, in plain Node (imports.ts);
 * - builds a deployment's own web app with the installed `buildWebApp`
 *   (web/build.ts, a page of its own in web/start/);
 * - type-checks the host and the web app against the installed declarations;
 * - runs the host: `createEmbassy` on PGlite with that web app, set up by its
 *   admin, rendering the deployment's page (host.ts). Nothing listens on a port.
 *
 *   node scripts/pack-check.ts [--keep]     --keep leaves the folder and prints it
 *
 * It needs the registry for the packages' own dependencies, as an install does.
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const keep = process.argv.includes('--keep');
const work = await mkdtemp(join(tmpdir(), 'embassy-pack-check-'));
const project = join(work, 'project');

function run(command: string, args: string[], cwd: string): void {
  console.log(`\n$ ${command} ${args.join(' ')}`);
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

/**
 * Type-checks with the library checks on, so the packages' declarations are
 * checked too. Errors inside other libraries' declarations (drizzle-orm's
 * other dialects, Better Auth's Bun types) are theirs, and only counted.
 */
function typeCheck(config: string): void {
  console.log(`\n$ tsc -p ${config}`);
  let output = '';
  try {
    execFileSync('pnpm', ['exec', 'tsc', '-p', config], { cwd: project, encoding: 'utf8' });
  } catch (error) {
    output = String((error as { stdout?: string }).stdout ?? error);
  }
  const errors = output.split('\n').filter((line) => line.includes('error TS'));
  const ours = errors.filter((line) => {
    const file = line.split('(')[0]!;
    const at = file.lastIndexOf('node_modules/');
    return at < 0 || file.slice(at + 'node_modules/'.length).startsWith('@embassys/');
  });
  for (const line of ours) console.error(line);
  if (ours.length) throw new Error(`${config}: ${ours.length} type errors`);
  console.log(`no errors (${errors.length} in other libraries' declarations)`);
}

/** The workspace catalog's version of each dependency (pnpm-workspace.yaml). */
async function catalog(): Promise<Record<string, string>> {
  const text = await readFile(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
  const section = /^catalog:\n((?:[ ]{2}.*\n)+)/m.exec(text)?.[1] ?? '';
  const versions: Record<string, string> = {};
  for (const [, name, version] of section.matchAll(/^ {2}'?([^':]+)'?: (.+)$/gm))
    versions[name!] = version!.trim();
  return versions;
}

try {
  run('bash', ['scripts/pack.sh', join(work, 'packed')], ROOT);
  await cp(join(ROOT, 'scripts/pack-check'), project, { recursive: true });

  // Every Embassy package from its tarball: the project's own and theirs.
  const tarballs: Record<string, string> = {};
  for (const file of (await readdir(join(work, 'packed'))).sort()) {
    const name = /^embassys-(.+)-\d+\.\d+\.\d+\.tgz$/.exec(file)?.[1];
    if (name) tarballs[`@embassys/${name}`] = `file:../packed/${file}`;
  }
  const versions = await catalog();
  const from = (...names: string[]) =>
    Object.fromEntries(
      names.map((name) => {
        if (!versions[name]) throw new Error(`${name} is not in the catalog`);
        return [name, versions[name]];
      }),
    );
  await writeFile(
    join(project, 'package.json'),
    JSON.stringify(
      {
        name: 'embassy-pack-check',
        private: true,
        type: 'module',
        dependencies: {
          ...tarballs,
          // What the deployment's own web build imports, as its package would depend on.
          ...from(
            '@tanstack/react-query',
            '@tanstack/react-router',
            '@tanstack/react-start',
            'react',
            'react-dom',
          ),
        },
        devDependencies: {
          // The optional peers: the web build's Vite+ and the test storage's PGlite.
          ...from('@electric-sql/pglite', 'vite-plus'),
          ...from('@types/node', '@types/react', '@types/react-dom', 'typescript'),
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(project, 'pnpm-workspace.yaml'),
    'overrides:\n' +
      Object.entries(tarballs)
        .map(([name, spec]) => `  '${name}': '${spec}'\n`)
        .join('') +
      // As this workspace allows them (pnpm-workspace.yaml).
      'allowBuilds:\n  esbuild: true\n',
  );

  run('pnpm', ['install'], project);
  run('node', ['imports.ts'], project);
  run('node', ['web/build.ts'], project);
  typeCheck('tsconfig.json');
  typeCheck('web/tsconfig.json');
  run('node', ['host.ts'], project);
  console.log('\nThe packed packages install and work outside the workspace.');
} finally {
  if (keep) console.log(`kept ${work}`);
  else await rm(work, { recursive: true, force: true });
}

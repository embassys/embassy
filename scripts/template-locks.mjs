// Prepare standalone npm projects before the package is publicly available.
// Generate locks with the exact tarball and use its registry URL for consumers.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const { version } = read('package.json');
const name = '@embassys/server';
const archive = resolve(process.argv[2] ?? 'packed/embassys-server-' + version + '.tgz');
for (const host of readdirSync('templates')) {
  const dir = join('templates', host);
  const temp = mkdtempSync(join(tmpdir(), 'embassy-template-'));
  try {
    const pkg = read(join(dir, 'package.json'));
    pkg.dependencies[name] = 'file:' + archive;
    write(join(temp, 'package.json'), pkg);
    execFileSync(
      'npm',
      ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: temp, stdio: 'inherit' },
    );
    const lock = read(join(temp, 'package-lock.json'));
    const server = lock.packages['node_modules/' + name];
    if (server.version !== version || !server.integrity)
      throw new Error('Unexpected server archive');
    pkg.dependencies[name] = version;
    lock.packages[''].dependencies[name] = version;
    server.resolved = 'https://registry.npmjs.org/@embassys/server/-/server-' + version + '.tgz';
    write(join(dir, 'package.json'), pkg);
    write(join(dir, 'package-lock.json'), lock);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

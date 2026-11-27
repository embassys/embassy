/**
 * `scripts/update.ts` (D147), on real git repositories: an upstream with two
 * releases and a deploy button's copy of the first, without its history.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';

const SCRIPT = fileURLToPath(new URL('../../../scripts/update.ts', import.meta.url));
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
let dir: string;
let upstream: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

function write(repo: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
}

const release = (version: string, readme: string) => ({
  'package.json': `{\n  "name": "embassy",\n  "version": "${version}"\n}\n`,
  'README.md': readme,
  'wrangler.jsonc': '{\n  "name": "embassy",\n  "main": "dist/worker.js"\n}\n',
});

/** A deploy button's copy of v0.1.0: the files as one commit, with the script, and the host's own edit. */
function copy(name: string, change: Record<string, string> = {}): string {
  const repo = join(dir, name);
  mkdirSync(repo);
  git(repo, 'init', '--quiet', '-b', 'main');
  write(repo, release('0.1.0', 'Embassy\n\nVersion one.\n'));
  write(repo, { 'wrangler.jsonc': '{\n  "name": "embassy-ada",\n  "main": "dist/worker.js"\n}\n' });
  write(repo, change);
  mkdirSync(join(repo, 'scripts'));
  copyFileSync(SCRIPT, join(repo, 'scripts/update.ts'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'Initial commit');
  return repo;
}

function update(repo: string, ...args: string[]) {
  return spawnSync('node', ['scripts/update.ts', '--upstream', upstream, ...args], {
    cwd: repo,
    env,
    encoding: 'utf8',
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'embassy-update-'));
  upstream = join(dir, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '--quiet', '-b', 'main');
  write(upstream, release('0.1.0', 'Embassy\n\nVersion one.\n'));
  write(upstream, { 'scripts/update.ts': readFileSync(SCRIPT, 'utf8') });
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '--quiet', '-m', '0.1.0');
  git(upstream, 'tag', 'v0.1.0');
  write(upstream, release('0.2.0', 'Embassy\n\nVersion two.\n'));
  write(upstream, {
    'src/new.ts': 'export const added = true;\n',
    '.github/workflows/new.yml': 'name: new\n',
  });
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '--quiet', '-m', '0.2.0');
  git(upstream, 'tag', 'v0.2.0');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('updating a copy (D147)', () => {
  test('applies upstream’s changes as one commit, keeping the host’s own edit', () => {
    const repo = copy('plain');
    const checked = update(repo, '--check');
    expect(checked.stdout).toContain('Update due: v0.1.0 to v0.2.0.');
    const done = update(repo);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain('Updated v0.1.0 to v0.2.0.');
    expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))).toMatchObject({
      version: '0.2.0',
    });
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toContain('Version two.');
    expect(readFileSync(join(repo, 'src/new.ts'), 'utf8')).toContain('added');
    // The host's own edit stays.
    expect(readFileSync(join(repo, 'wrangler.jsonc'), 'utf8')).toContain('embassy-ada');
    // Workflow files are left alone: the workflow's token may not change them.
    expect(() => readFileSync(join(repo, '.github/workflows/new.yml'))).toThrow();
    expect(git(repo, 'log', '--format=%s')).toBe(
      'Update Embassy to v0.2.0 (from v0.1.0)\nInitial commit',
    );
    expect(git(repo, 'status', '--porcelain')).toBe('');
    // Running again finds nothing to do.
    expect(update(repo).stdout).toContain('Up to date: v0.2.0.');
  });

  test('stops, naming the file, when the copy changed the same lines, and commits nothing', () => {
    const repo = copy('changed', { 'README.md': 'Embassy\n\nMy own words.\n' });
    const head = git(repo, 'rev-parse', 'HEAD');
    const done = update(repo);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('README.md');
    expect(done.stderr).toContain('Nothing was committed');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  test('a release upstream doesn’t have is refused', () => {
    const repo = copy('unknown');
    expect(update(repo, '--to', 'v9.9.9').stderr).toContain('Upstream has no release v9.9.9.');
  });
});

/**
 * Brings a copy of this repository up to Embassy's latest release (D147).
 * A deploy button copies the repository into the self-hoster's GitHub
 * account without its history, so GitHub's Sync fork can't update it; this
 * script, which the "Update Embassy" workflow runs (`.github/workflows/update.yml`),
 * applies what changed upstream between the copy's version and the latest
 * release, and the host deploys the new commit as it deploys any push.
 *
 *   node scripts/update.ts [--upstream <git url>] [--to vX.Y.Z] [--check]
 *
 * The copy's version is the root `package.json`'s; the latest is the highest
 * `vX.Y.Z` tag upstream (or `--to`). Upstream's changes between the two
 * releases are applied as a three-way patch, so changes a host made to its
 * copy (Cloudflare renames the Worker in `wrangler.jsonc`) are kept; a change
 * the copy made to the same lines stops the update and names the files, and
 * nothing is committed. Workflow files are left alone: the workflow's token
 * may not change them. `--check` only says whether an update is due.
 * Exits 0 when up to date or updated (one new commit), 1 when it cannot update.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const upstream = option('--upstream') ?? 'https://github.com/embassys/embassy.git';
const checkOnly = args.includes('--check');

function git(...command: string[]): string {
  return execFileSync('git', command, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
}

type Version = [number, number, number];
const parse = (text: string): Version | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const show = (v: Version) => `v${v.join('.')}`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const running = parse(
  (JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { version: string }).version,
);
if (!running) fail('The root package.json has no version like 1.2.3.');

const tags = git('ls-remote', '--tags', '--refs', upstream)
  .split('\n')
  .map((line) => parse(line.split('refs/tags/')[1] ?? ''))
  .filter((v): v is Version => v !== null)
  .sort(compare);
const wanted = option('--to');
const target = wanted ? parse(wanted) : tags.at(-1);
if (!target) fail(wanted ? `${wanted} is not a version like v1.2.3.` : 'Upstream has no releases.');
if (!tags.some((v) => compare(v, target) === 0)) fail(`Upstream has no release ${show(target)}.`);
if (compare(target, running) <= 0) {
  console.log(`Up to date: ${show(running)}.`);
  process.exit(0);
}
if (checkOnly) {
  console.log(`Update due: ${show(running)} to ${show(target)}.`);
  process.exit(0);
}
if (!tags.some((v) => compare(v, running) === 0))
  fail(`Upstream has no release ${show(running)} to update from; update by hand.`);
if (git('status', '--porcelain')) fail('The checkout has uncommitted changes.');

const from = show(running);
const to = show(target);
git('fetch', '--quiet', '--no-tags', upstream, `refs/tags/${from}:refs/embassy/${from}`);
git('fetch', '--quiet', '--no-tags', upstream, `refs/tags/${to}:refs/embassy/${to}`);
// What changed upstream between the two releases, workflow files left out.
const patch = execFileSync(
  'git',
  [
    'diff',
    '--binary',
    `refs/embassy/${from}`,
    `refs/embassy/${to}`,
    '--',
    '.',
    ':!.github/workflows',
  ],
  { cwd: root, maxBuffer: 256 << 20 },
);
try {
  execFileSync('git', ['apply', '--3way', '--index', '--whitespace=nowarn'], {
    cwd: root,
    input: patch,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch {
  const conflicted = git('diff', '--name-only', '--diff-filter=U');
  git('reset', '--hard', '--quiet', 'HEAD');
  fail(
    `Updating ${from} to ${to} changes lines this copy changed too${
      conflicted ? `:\n  ${conflicted.split('\n').join('\n  ')}` : '.'
    }\nNothing was committed. Update these files by hand, or start a new copy from ${to}.`,
  );
}
git('commit', '--quiet', '-m', `Update Embassy to ${to} (from ${from})`);
console.log(`Updated ${from} to ${to}.`);

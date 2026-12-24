import { execFileSync } from 'node:child_process';
import { githubRepository } from '@embassys/server';

let repository = null;
try {
  repository = githubRepository(
    execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  );
} catch {
  // A standalone checkout may have no origin.
}
const run = (...args) => execFileSync('wrangler', args, { stdio: 'inherit' });
run('d1', 'migrations', 'apply', 'DB', '--remote');
run('deploy', '--define', '__EMBASSY_COPY__:' + JSON.stringify(repository));

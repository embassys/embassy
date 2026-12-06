/**
 * Unified CLI for the hermetic E2E suite (`pnpm e2e`).
 *
 *   pnpm e2e                         # fast local Node + PGlite + all provider mocks
 *   pnpm e2e --target cloudflare     # built Cloudflare Worker (workerd + local D1)
 *   pnpm e2e --target docker         # built Docker container + Postgres 17
 *   pnpm e2e --grep "two-person"     # run matching journeys only
 *   pnpm e2e --headed                # visible Chromium browser
 *   pnpm e2e --trace                 # record Playwright traces & screenshots to test-results/e2e/
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { E2E_TARGETS, resolveTargetId } from './targets/resolve.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    target: { type: 'string', short: 't' },
    grep: { type: 'string', short: 'g' },
    headed: { type: 'boolean', default: false },
    trace: { type: 'boolean', default: false },
    rebuild: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(`Usage: pnpm e2e [options] [test-files...]

Options:
  -t, --target <id>   Runtime target: ${E2E_TARGETS.join(' | ')} (default: node)
  -g, --grep <pat>    Run only tests matching pattern
      --headed        Show Chromium browser window
      --trace         Save Playwright traces & card screenshots to test-results/e2e/
      --rebuild       Rebuild adapter bundle/image before running (cloudflare/docker)
  -h, --help          Show this help
`);
  process.exit(0);
}

const target = resolveTargetId(values.target);
const vitestArgs = ['exec', 'vp', 'test', 'run', 'apps/e2e'];
if (values.grep) vitestArgs.push('-t', values.grep);
for (const file of positionals) vitestArgs.push(file);

const result = spawnSync('pnpm', vitestArgs, {
  cwd: REPO,
  stdio: 'inherit',
  env: {
    ...process.env,
    E2E_TARGET: target,
    ...(values.headed ? { E2E_HEADED: '1' } : {}),
    ...(values.trace ? { E2E_TRACE: '1' } : {}),
    ...(values.rebuild ? { E2E_REBUILD: '1' } : {}),
  },
});

process.exit(result.status ?? 1);

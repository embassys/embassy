/**
 * Cloudflare Worker E2E target: builds `adapters/cloudflare` (when missing or
 * `E2E_REBUILD=1`), applies real D1 migrations in a temporary persistence
 * folder, and boots `wrangler dev` inside `workerd` on an ephemeral port.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Vault } from '@embassys/core';
import { startE2eMocks } from './mocks.ts';
import type { RunningE2eTarget } from './types.ts';

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const ADAPTER = join(REPO, 'adapters/cloudflare');
const BUILT = join(ADAPTER, 'dist/embassy');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitHealthy(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // Still starting.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Cloudflare Worker at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

export async function startCloudflareTarget(): Promise<RunningE2eTarget> {
  const secret = Vault.generateKey() + Vault.generateKey();
  const mocks = await startE2eMocks();
  const dir = await mkdtemp(join(tmpdir(), 'embassy-e2e-cf-'));
  const persist = join(dir, 'state');
  let configPath: string | null = null;
  let child: ChildProcess | null = null;

  const cleanup = async () => {
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child?.kill('SIGKILL');
          resolve();
        }, 5_000);
        child!.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (configPath) await rm(configPath, { force: true });
    await rm(dir, { recursive: true, force: true });
    await mocks.close();
  };

  try {
    if (!existsSync(join(BUILT, 'wrangler.json')) || process.env.E2E_REBUILD === '1') {
      // Strip Vitest env vars so adapters/cloudflare/vite.config.ts selects the
      // Cloudflare Worker build plugin rather than cloudflareTest().
      const buildEnv: NodeJS.ProcessEnv = {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        CI: '1',
      };
      delete buildEnv.VITEST;
      delete buildEnv.VITEST_WORKER_ID;
      delete buildEnv.VITEST_POOL_ID;
      await execFileAsync('pnpm', ['--filter', '@embassys/cloudflare', 'build'], {
        cwd: REPO,
        env: buildEnv,
      });
    }

    const runId = crypto.randomUUID().slice(0, 8);
    const config = JSON.parse(await readFile(join(BUILT, 'wrangler.json'), 'utf8')) as {
      name: string;
      vars?: Record<string, string>;
      [key: string]: unknown;
    };
    config.name = `embassy-e2e-${runId}`;
    config.vars = { ...(config.vars ?? {}), EMBASSY_SECRET: secret };
    configPath = join(BUILT, `wrangler.e2e-${runId}.json`);
    await writeFile(configPath, JSON.stringify(config, null, 2));

    await execFileAsync(
      'pnpm',
      [
        'exec',
        'wrangler',
        'd1',
        'migrations',
        'apply',
        'DB',
        '--local',
        '--config',
        configPath,
        '--persist-to',
        persist,
      ],
      { cwd: ADAPTER, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } },
    );

    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const logs: string[] = [];

    child = spawn(
      'pnpm',
      [
        'exec',
        'wrangler',
        'dev',
        '--config',
        configPath,
        '--local',
        '--persist-to',
        persist,
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
      ],
      {
        cwd: ADAPTER,
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout?.on('data', (d) => logs.push(String(d)));
    child.stderr?.on('data', (d) => logs.push(String(d)));

    try {
      await waitHealthy(baseUrl);
    } catch (error) {
      throw new Error(`${String(error)}\n${logs.slice(-20).join('')}`);
    }

    return {
      id: 'cloudflare',
      baseUrl,
      secret,
      mocksWired: false,
      mocks,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

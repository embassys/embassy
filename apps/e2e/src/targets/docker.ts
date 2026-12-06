/**
 * Docker E2E target: starts a disposable Postgres 17 container and the built
 * Embassy Docker image (`Dockerfile` at the repository root) on an isolated
 * Docker bridge network and ephemeral loopback port, then tears everything
 * down on `close()`.
 */
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Vault } from '@embassys/core';
import { startE2eMocks } from './mocks.ts';
import type { RunningE2eTarget } from './types.ts';

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL('../../../..', import.meta.url));

async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { cwd: REPO });
  return stdout.trim();
}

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

async function waitHealthy(baseUrl: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // Still starting.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Docker container at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

export async function startDockerTarget(): Promise<RunningE2eTarget> {
  const secret = Vault.generateKey() + Vault.generateKey();
  const mocks = await startE2eMocks();
  const runId = crypto.randomUUID().slice(0, 8);
  const network = `embassy-e2e-net-${runId}`;
  const dbName = `embassy-e2e-pg-${runId}`;
  const appName = `embassy-e2e-app-${runId}`;
  const imageTag = process.env.E2E_DOCKER_IMAGE ?? 'embassy-e2e:local';

  let networkCreated = false;
  let dbCreated = false;
  let appCreated = false;

  const cleanup = async () => {
    if (appCreated) await docker(['rm', '-f', appName]).catch(() => undefined);
    if (dbCreated) await docker(['rm', '-f', dbName]).catch(() => undefined);
    if (networkCreated) await docker(['network', 'rm', network]).catch(() => undefined);
    await mocks.close();
  };

  try {
    await docker(['info']);
    if (!process.env.E2E_DOCKER_IMAGE || process.env.E2E_REBUILD === '1') {
      await docker(['build', '-t', imageTag, '.']);
    }
    await docker(['network', 'create', network]);
    networkCreated = true;

    await docker([
      'run',
      '-d',
      '--name',
      dbName,
      '--network',
      network,
      '-e',
      'POSTGRES_USER=embassy',
      '-e',
      'POSTGRES_PASSWORD=embassy',
      '-e',
      'POSTGRES_DB=embassy',
      'postgres:17-alpine',
    ]);
    dbCreated = true;

    const dbDeadline = Date.now() + 30_000;
    while (Date.now() < dbDeadline) {
      try {
        await docker(['exec', dbName, 'pg_isready', '-U', 'embassy', '-d', 'embassy']);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    const port = await freePort();
    await docker([
      'run',
      '-d',
      '--name',
      appName,
      '--network',
      network,
      '-p',
      `127.0.0.1:${port}:3000`,
      '-e',
      `EMBASSY_SECRET=${secret}`,
      '-e',
      `DATABASE_URL=postgres://embassy:embassy@${dbName}:5432/embassy`,
      imageTag,
    ]);
    appCreated = true;

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitHealthy(baseUrl);
    return {
      id: 'docker',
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

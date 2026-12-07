/**
 * Cloudflare targets. Both deploy the Worker the adapter builds
 * (`adapters/cloudflare/dist`) with its own D1 database:
 *
 * - `cloudflare`: a throwaway Worker and D1 database on the test account,
 *   deleted at the end. Authenticated via pure env vars (`CLOUDFLARE_API_TOKEN`
 *   + `CLOUDFLARE_ACCOUNT_ID`) so laptops and CI run identically; a legacy
 *   Wrangler profile (`LIVE_CLOUDFLARE_PROFILE`) still works locally.
 * - `local`: `wrangler dev` in workerd with a local D1 database in a temporary
 *   folder. It needs no account, so it also checks the runner itself.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@embassys/storage-d1';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import type { CloudflareAuth } from '../env.ts';
import {
  inlineSql,
  REPO,
  run,
  waitUntilServing,
  type DeployOptions,
  type Deployment,
  type ConnectionRow,
  type Target,
} from './target.ts';

const ADAPTER = join(REPO, 'adapters/cloudflare');
const BUILT = join(ADAPTER, 'dist/embassy');

interface WranglerConfig {
  name: string;
  vars?: Record<string, string>;
  d1_databases: { binding: string; database_name: string; database_id: string }[];
  [key: string]: unknown;
}

/** Normalizes legacy string profile or structured `CloudflareAuth`. */
function normalizeAuth(auth: CloudflareAuth | string | undefined): CloudflareAuth | undefined {
  if (!auth) return undefined;
  if (typeof auth === 'string') return { mode: 'profile', profile: auth };
  return auth;
}

/** Builds Wrangler CLI args and env for either pure env-var auth or a legacy profile. */
export function wranglerInvocation(
  args: string[],
  auth: CloudflareAuth | string | undefined,
): { args: string[]; env: Record<string, string | undefined> } {
  const normalized = normalizeAuth(auth);
  if (normalized?.mode === 'api-token') {
    return {
      args: ['exec', 'wrangler', ...args],
      env: {
        WRANGLER_SEND_METRICS: 'false',
        CI: '1',
        CLOUDFLARE_API_TOKEN: normalized.apiToken,
        CLOUDFLARE_ACCOUNT_ID: normalized.accountId,
      },
    };
  }
  return {
    args: [
      'exec',
      'wrangler',
      ...args,
      ...(normalized?.mode === 'profile' ? ['--profile', normalized.profile] : []),
    ],
    env: { WRANGLER_SEND_METRICS: 'false', CI: '1' },
  };
}

export function wrangler(
  args: string[],
  auth: CloudflareAuth | string | undefined,
): Promise<string> {
  const invocation = wranglerInvocation(args, auth);
  return run('pnpm', invocation.args, { cwd: ADAPTER, env: invocation.env });
}

/** Writes a copy of the built config with this run's name, database and vars. */
async function writeConfig(
  runId: string,
  database: { name: string; id: string },
  vars: Record<string, string>,
): Promise<string> {
  const config = JSON.parse(await readFile(join(BUILT, 'wrangler.json'), 'utf8')) as WranglerConfig;
  config.name = `embassy-live-${runId}`;
  config.vars = vars;
  config.d1_databases = config.d1_databases.map((db) => ({
    ...db,
    database_name: database.name,
    database_id: database.id,
  }));
  // Next to the generated one, so its relative `main` and `migrations_dir` still resolve.
  const path = join(BUILT, `wrangler.live-${runId}.json`);
  await writeFile(path, JSON.stringify(config, null, 2));
  return path;
}

async function secretsFile(dir: string, secrets: Record<string, string>): Promise<string> {
  const path = join(dir, 'secrets.json');
  await writeFile(path, JSON.stringify(secrets), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

/** The D1 insert for a connection, built from the same Drizzle schema the server uses. */
export function connectionInsert(row: ConnectionRow): string {
  const db = drizzle(async () => ({ rows: [] }), { schema });
  const { sql, params } = db.insert(schema.connections).values(row).toSQL();
  return inlineSql(sql, params);
}

function rows(output: string): Record<string, unknown>[] {
  // `--json` prints one result object per statement.
  const parsed = JSON.parse(output.slice(output.indexOf('['))) as {
    results?: Record<string, unknown>[];
  }[];
  return parsed.flatMap((result) => result.results ?? []);
}

export function cloudflareTarget(auth: CloudflareAuth | string | undefined): Target {
  const resolved = normalizeAuth(auth);
  return {
    id: 'cloudflare',
    async deploy({ runId, vars, secrets, log }: DeployOptions): Promise<Deployment> {
      if (!resolved) {
        throw new Error(
          'Cloudflare target requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID ' +
            '(or legacy LIVE_CLOUDFLARE_PROFILE) so no personal Wrangler login is ever used.',
        );
      }
      const name = `embassy-live-${runId}`;
      const dir = await mkdtemp(join(tmpdir(), 'embassy-live-'));
      let configPath: string | null = null;
      let workerCreated = false;
      let databaseCreated = false;

      const destroy = async () => {
        if (workerCreated) {
          await wrangler(['delete', '--name', name, '--force'], resolved).catch((error) =>
            log(`could not delete Worker ${name}: ${error.message}`),
          );
          workerCreated = false;
        }
        if (databaseCreated) {
          await wrangler(['d1', 'delete', name, '--skip-confirmation'], resolved).catch((error) =>
            log(`could not delete D1 database ${name}: ${error.message}`),
          );
          databaseCreated = false;
        }
        if (configPath) await rm(configPath, { force: true });
        await rm(dir, { recursive: true, force: true });
      };

      try {
        await wrangler(['d1', 'create', name], resolved);
        databaseCreated = true;
        const databases = JSON.parse(await wrangler(['d1', 'list', '--json'], resolved)) as {
          name: string;
          uuid: string;
        }[];
        const database = databases.find((db) => db.name === name);
        if (!database) throw new Error(`D1 database ${name} was created but is not listed`);
        log(`created D1 database ${name}`);

        configPath = await writeConfig(runId, { name, id: database.uuid }, vars);
        await wrangler(
          ['d1', 'migrations', 'apply', 'DB', '--remote', '--config', configPath],
          resolved,
        );
        log('applied migrations');
        const secretsPath = await secretsFile(dir, secrets);
        const first = await wrangler(
          ['deploy', '--config', configPath, '--secrets-file', secretsPath],
          resolved,
        );
        workerCreated = true;
        await rm(secretsPath, { force: true });
        // The server learns its address at setup, so one deploy is enough.
        const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(first)?.[0];
        if (!url) throw new Error(`could not find the workers.dev URL in:\n${first}`);
        log(`deployed ${url}`);
        // Require consecutive 200/302 answers so fresh *.workers.dev edge routing settles across POPs.
        await waitUntilServing(url, 90_000, 5);

        const deployment: Deployment = {
          url,
          async query(sql) {
            return rows(
              await wrangler(
                [
                  'd1',
                  'execute',
                  'DB',
                  '--remote',
                  '--json',
                  '--config',
                  configPath!,
                  '--command',
                  sql,
                ],
                resolved,
              ),
            );
          },
          async addConnection(row) {
            await deployment.query(connectionInsert(row));
          },
          destroy,
        };
        return deployment;
      } catch (error) {
        await destroy();
        throw error;
      }
    },
  };
}

export function localTarget(): Target {
  return {
    id: 'local',
    async deploy({ runId, vars, secrets, log }: DeployOptions): Promise<Deployment> {
      const dir = await mkdtemp(join(tmpdir(), 'embassy-live-'));
      const port = 8800 + Math.floor(Math.random() * 100);
      const url = `http://localhost:${port}`;
      const configPath = await writeConfig(
        runId,
        { name: 'embassy', id: '00000000-0000-0000-0000-000000000000' },
        vars,
      );
      const persist = join(dir, 'state');
      const envFile = join(dir, '.env');
      await writeFile(
        envFile,
        Object.entries(secrets)
          .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
          .join('\n'),
        { mode: 0o600 },
      );
      let child: ChildProcess | null = null;
      const destroy = async () => {
        if (child && child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise((resolve) => child?.once('close', resolve));
        }
        child = null;
        await rm(configPath, { force: true });
        await rm(dir, { recursive: true, force: true });
      };
      try {
        await wrangler(
          [
            'd1',
            'migrations',
            'apply',
            'DB',
            '--local',
            '--persist-to',
            persist,
            '--config',
            configPath,
          ],
          undefined,
        );
        child = spawn(
          'pnpm',
          [
            'exec',
            'wrangler',
            'dev',
            '--config',
            configPath,
            '--port',
            String(port),
            '--ip',
            '127.0.0.1',
            '--persist-to',
            persist,
            '--env-file',
            envFile,
          ],
          {
            cwd: ADAPTER,
            env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
            stdio: 'ignore',
          },
        );
        await waitUntilServing(url, 60_000);
        log(`serving ${url}`);
        const deployment: Deployment = {
          url,
          async query(sql) {
            return rows(
              await wrangler(
                [
                  'd1',
                  'execute',
                  'DB',
                  '--local',
                  '--persist-to',
                  persist,
                  '--json',
                  '--config',
                  configPath,
                  '--command',
                  sql,
                ],
                undefined,
              ),
            );
          },
          async addConnection(row) {
            await deployment.query(connectionInsert(row));
          },
          destroy,
        };
        return deployment;
      } catch (error) {
        await destroy();
        throw error;
      }
    },
  };
}

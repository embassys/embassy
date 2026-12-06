/**
 * Pluggable writable token store with cross-process locking for providers
 * that rotate refresh tokens on every refresh (such as Todoist).
 *
 * Supported backends (selected by env vars, highest priority first):
 * 1. `file` (`LIVE_TODOIST_TOKEN_FILE`): atomic JSON file (`0o600`) with an
 *    exclusive lockfile (`<path>.lock`). Works on Linux, macOS, and self-hosted runners.
 * 2. `1password` (`LIVE_TODOIST_1PASSWORD_ITEM`): reads and updates an item field
 *    via `op item get` / `op item edit` (needs a writable 1Password service account).
 * 3. `keychain` (`LIVE_TODOIST_KEYCHAIN`): macOS Keychain via `security`.
 * 4. `env` (`LIVE_TODOIST_REFRESH_TOKEN` only): read-only fallback.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { todoist, type TodoistSettings } from '@embassys/connector-todoist';
import * as z from 'zod';

const execFileAsync = promisify(execFile);

const LOCK_STALE_MS = 5 * 60_000;
const LOCK_RETRY_MS = 100;
const LOCK_TIMEOUT_MS = 30_000;

export type TokenStoreBackend = 'file' | '1password' | 'keychain' | 'env';

export interface TokenStore {
  readonly backend: TokenStoreBackend;
  readonly writable: boolean;
  read(): Promise<string | undefined>;
  write(token: string): Promise<void>;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
}

export type TodoistTokenStoreConfig =
  | { backend: 'file'; path: string; seedToken?: string | undefined }
  | {
      backend: '1password';
      item: string;
      vault?: string | undefined;
      field: string;
      seedToken?: string | undefined;
    }
  | { backend: 'keychain'; service: string; seedToken?: string | undefined }
  | { backend: 'env'; token: string };

export interface TokenStoreOptions {
  /** Override lock retry/timeout timings (for unit tests). */
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  lockRetryMs?: number;
  /** Override the `op` or `security` command runner (for unit tests). */
  exec?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  /** Suppress printing raw tokens even on the `env` backend (default: true when `CI` is set). */
  noPrintSecrets?: boolean;
  log?: (line: string) => void;
}

const storedFileSchema = z.object({
  refreshToken: z.string().min(1),
  updatedAt: z.string().optional(),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number; retryMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const retryMs = options.retryMs ?? LOCK_RETRY_MS;
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const owner = `${process.pid}-${randomUUID()}`;
  let acquired = false;

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ owner, createdAt: Date.now() }));
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      // Clear a lock left behind by a crashed process.
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for token store lock at ${lockPath}`);
      }
      await sleep(retryMs);
    }
  }

  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true }).catch(() => {});
  }
}

function localLockPath(name: string): string {
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
  return join(tmpdir(), `embassy-live-token-${digest}.lock`);
}

function fileTokenStore(
  config: Extract<TodoistTokenStoreConfig, { backend: 'file' }>,
  options: TokenStoreOptions,
): TokenStore {
  const lockPath = `${config.path}.lock`;
  return {
    backend: 'file',
    writable: true,
    async read() {
      try {
        const raw = (await readFile(config.path, 'utf8')).trim();
        if (!raw) return config.seedToken;
        if (raw.startsWith('{')) {
          return storedFileSchema.parse(JSON.parse(raw)).refreshToken;
        }
        return raw;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return config.seedToken;
        throw error;
      }
    },
    async write(token) {
      await mkdir(dirname(config.path), { recursive: true });
      const temp = `${config.path}.tmp-${process.pid}-${randomUUID()}`;
      const payload = JSON.stringify(
        { refreshToken: token, updatedAt: new Date().toISOString() },
        null,
        2,
      );
      await writeFile(temp, `${payload}\n`, { mode: 0o600 });
      await chmod(temp, 0o600);
      await rename(temp, config.path);
      options.log?.(`Kept the new Todoist refresh token in ${config.path}.`);
    },
    withLock(fn) {
      return withFileLock(lockPath, fn, {
        timeoutMs: options.lockTimeoutMs,
        staleMs: options.lockStaleMs,
        retryMs: options.lockRetryMs,
      });
    },
  };
}

function onePasswordTokenStore(
  config: Extract<TodoistTokenStoreConfig, { backend: '1password' }>,
  options: TokenStoreOptions,
): TokenStore {
  const exec = options.exec ?? ((file, args) => execFileAsync(file, args, { encoding: 'utf8' }));
  const vaultArgs = config.vault ? ['--vault', config.vault] : [];

  return {
    backend: '1password',
    writable: true,
    async read() {
      try {
        const { stdout } = await exec('op', [
          'item',
          'get',
          config.item,
          ...vaultArgs,
          '--fields',
          config.field,
          '--reveal',
        ]);
        return stdout.trim() || config.seedToken;
      } catch {
        return config.seedToken;
      }
    },
    async write(token) {
      await exec('op', [
        'item',
        'edit',
        config.item,
        ...vaultArgs,
        `${config.field}[password]=${token}`,
      ]);
      options.log?.(
        `Kept the new Todoist refresh token in 1Password (${config.item}/${config.field}).`,
      );
    },
    withLock(fn) {
      return withFileLock(
        localLockPath(`1password:${config.vault ?? ''}:${config.item}:${config.field}`),
        fn,
        {
          timeoutMs: options.lockTimeoutMs,
          staleMs: options.lockStaleMs,
          retryMs: options.lockRetryMs,
        },
      );
    },
  };
}

function keychainTokenStore(
  config: Extract<TodoistTokenStoreConfig, { backend: 'keychain' }>,
  options: TokenStoreOptions,
): TokenStore {
  const exec = options.exec ?? ((file, args) => execFileAsync(file, args, { encoding: 'utf8' }));
  const username = userInfo().username;

  return {
    backend: 'keychain',
    writable: true,
    async read() {
      try {
        const { stdout } = await exec('security', [
          'find-generic-password',
          '-a',
          username,
          '-s',
          config.service,
          '-w',
        ]);
        return stdout.trim() || config.seedToken;
      } catch {
        return config.seedToken;
      }
    },
    async write(token) {
      await exec('security', [
        'add-generic-password',
        '-U',
        '-a',
        username,
        '-s',
        config.service,
        '-w',
        token,
      ]);
      options.log?.(`Kept the new Todoist refresh token in the Keychain (${config.service}).`);
    },
    withLock(fn) {
      return withFileLock(localLockPath(`keychain:${config.service}`), fn, {
        timeoutMs: options.lockTimeoutMs,
        staleMs: options.lockStaleMs,
        retryMs: options.lockRetryMs,
      });
    },
  };
}

function envTokenStore(
  config: Extract<TodoistTokenStoreConfig, { backend: 'env' }>,
  options: TokenStoreOptions,
): TokenStore {
  const suppressPrint =
    options.noPrintSecrets ?? Boolean(process.env.CI || process.env.LIVE_NO_PRINT_SECRETS);
  let current = config.token;

  return {
    backend: 'env',
    writable: false,
    async read() {
      return current || undefined;
    },
    async write(token) {
      current = token;
      if (suppressPrint) {
        options.log?.(
          'Todoist rotated the refresh token, but no writable token store is configured ' +
            '(set LIVE_TODOIST_TOKEN_FILE, LIVE_TODOIST_1PASSWORD_ITEM, or LIVE_TODOIST_KEYCHAIN).',
        );
        return;
      }
      console.log('\nStore this as LIVE_TODOIST_REFRESH_TOKEN; the one before it stops working:\n');
      console.log(token);
    },
    withLock(fn) {
      return fn();
    },
  };
}

export function createTodoistTokenStore(
  config: TodoistTokenStoreConfig,
  options: TokenStoreOptions = {},
): TokenStore {
  switch (config.backend) {
    case 'file':
      return fileTokenStore(config, options);
    case '1password':
      return onePasswordTokenStore(config, options);
    case 'keychain':
      return keychainTokenStore(config, options);
    case 'env':
      return envTokenStore(config, options);
  }
}

export interface TodoistRefreshResult {
  accessToken: string;
  refreshToken: string;
  rotated: boolean;
  expiresAt: Date | null;
  scopes: string[];
}

/**
 * Refreshes the Todoist token inside the store's lock and immediately persists
 * any rotated refresh token before releasing the lock.
 */
export async function refreshAndPersistTodoist(
  settings: TodoistSettings,
  store: TokenStore,
  fetchImpl: typeof fetch = fetch,
): Promise<TodoistRefreshResult> {
  return store.withLock(async () => {
    const refreshToken = await store.read();
    if (!refreshToken) {
      throw new Error(
        `No Todoist refresh token found in ${store.backend} store; run \`pnpm --filter @embassys/live todoist-login\` first.`,
      );
    }
    const tokens = await todoist.auth.refresh({ settings, refreshToken }, fetchImpl);
    const nextRefresh = tokens.refreshToken ?? refreshToken;
    const rotated = Boolean(tokens.refreshToken && tokens.refreshToken !== refreshToken);
    if (rotated) {
      await store.write(nextRefresh);
    }
    return {
      accessToken: tokens.accessToken,
      refreshToken: nextRefresh,
      rotated,
      expiresAt: tokens.expiresAt ?? null,
      scopes: tokens.scopes,
    };
  });
}

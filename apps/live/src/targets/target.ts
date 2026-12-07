/**
 * A provider target deploys a throwaway server, gives the runner a way to read
 * and write its database, and removes everything afterwards. Each provider
 * adapter adds one; everything after deployment is shared.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

export interface DeployOptions {
  runId: string;
  /** Plain settings (`vars`). The server has none of its own today. */
  vars: Record<string, string>;
  /** Secret settings; written only to short-lived files the target deletes. */
  secrets: Record<string, string>;
  log: (line: string) => void;
}

/** A connected account as the server stores it, tokens already sealed by its vault. */
export interface ConnectionRow {
  ownerId: string;
  connector: string;
  subject: string;
  label: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

export interface Deployment {
  /** The server's public origin, no trailing slash. */
  url: string;
  /** Runs one SQL statement against the server's database and returns its rows. */
  query(sql: string): Promise<Record<string, unknown>[]>;
  /**
   * Stores a connected account directly. Connecting through Google's consent
   * screen needs a person, so the runner seeds the test account's tokens here;
   * the consent flow itself is covered by the flow tests and the app check.
   */
  addConnection(row: ConnectionRow): Promise<void>;
  /** Removes the deployment and its database. Safe to call twice. */
  destroy(): Promise<void>;
}

export interface Target {
  id: string;
  deploy(options: DeployOptions): Promise<Deployment>;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/** Runs a command and returns its stdout; throws with stderr when it fails. */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else
        reject(
          new Error(`${command} ${args.join(' ')} exited ${code}\n${(stderr || stdout).trim()}`),
        );
    });
  });
}

/** Waits until the server answers its setup page (or sends a set-up server's visitor on). */
export async function waitUntilServing(
  url: string,
  timeoutMs = 90_000,
  consecutive = 1,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  let okStreak = 0;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/setup`, { redirect: 'manual' });
      if (response.status === 200 || response.status === 302) {
        okStreak++;
        if (okStreak >= consecutive) return;
      } else {
        okStreak = 0;
        if (response.status === 500) last = `500 ${(await response.text()).slice(0, 300)}`;
        else last = `${response.status}`;
      }
    } catch (error) {
      okStreak = 0;
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`${url} did not start serving: ${last}`);
}

/** A SQL literal for a value drizzle bound as a parameter. */
function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`cannot write ${typeof value} as SQL`);
}

/**
 * Inlines `?` parameters, for tools that take one SQL string (`wrangler d1
 * execute`). Only for statements whose text has no `?` of its own, such as
 * drizzle's generated inserts; values are always written as literals.
 */
export function inlineSql(sql: string, params: unknown[]): string {
  let index = 0;
  const out = sql.replace(/\?/g, () => {
    if (index >= params.length) throw new Error('more placeholders than parameters');
    return literal(params[index++]);
  });
  if (index !== params.length) throw new Error('more parameters than placeholders');
  return out;
}

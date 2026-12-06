/**
 * Automatic janitor / reaper for throwaway live-test resources.
 *
 * Every ephemeral live run uses a timestamped run ID (`<sec36>-<rand4>`, e.g.
 * `t8k2m1-a9f3`) so Workers (`embassy-live-<runId>`), D1 databases, Calendar
 * events, and Drive docs left behind by killed or timed-out runs are
 * automatically identified and reaped without touching active concurrent runs.
 */
import type { CloudflareAuth } from './env.ts';
import { removeSeededDocs, removeSeededEvents } from './google.ts';
import { removeLeftoverEvents as removeOutlookLeftovers } from './microsoft.ts';
import { wrangler } from './targets/cloudflare.ts';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
export const LIVE_RESOURCE_PREFIX = 'embassy-live-';

/**
 * Generates a compact, URL- and Worker-safe timestamped run ID:
 * `<base36-unix-seconds>-<4-char-random>` (11 chars, e.g. `t8k2m1-a9f3`).
 */
export function makeLiveRunId(now: Date = new Date()): string {
  const sec = Math.floor(now.getTime() / 1000).toString(36);
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${sec}-${rand}`;
}

/**
 * Extracts the creation timestamp encoded in an `embassy-live-*` resource name,
 * supporting both the current `<sec36>-<rand4>` format (including `-b` peer
 * suffixes) and the legacy `<ms36><rand4>` format. Returns null for hand-named
 * resources (such as `embassy-live-alpha` from `servers up`).
 */
export function parseLiveResourceTimestamp(name: string): Date | null {
  if (!name.startsWith(LIVE_RESOURCE_PREFIX)) return null;
  const suffix = name.slice(LIVE_RESOURCE_PREFIX.length);

  // Current format: `<sec36>-<4char>` or `<sec36>-<4char>-<peer>`
  const current = /^([0-9a-z]{5,8})-[0-9a-z]{4}(?:-[a-z0-9]+)?$/.exec(suffix);
  if (current) {
    const sec = Number.parseInt(current[1]!, 36);
    // Sanity window: between 2020-01-01 and 2100-01-01.
    if (Number.isFinite(sec) && sec >= 1_577_836_800 && sec <= 4_102_444_800) {
      return new Date(sec * 1000);
    }
  }

  // Legacy format: `<ms36 (8 chars)><4rand>` (12 chars total)
  const legacy = /^([0-9a-z]{8})[0-9a-z]{4}$/.exec(suffix);
  if (legacy) {
    const ms = Number.parseInt(legacy[1]!, 36);
    if (Number.isFinite(ms) && ms >= 1_577_836_800_000 && ms <= 4_102_444_800_000) {
      return new Date(ms);
    }
  }

  return null;
}

export interface CloudflareReapOptions {
  /** Only reap resources older than this age in ms (default 60 minutes). */
  maxAgeMs?: number | undefined;
  /** Never reap resources belonging to this run ID (or its `-b` peer). */
  excludeRunId?: string | undefined;
  nowMs?: number | undefined;
  dryRun?: boolean | undefined;
  fetch?: typeof fetch | undefined;
  log?: (line: string) => void;
}

export interface CloudflareReapResult {
  workersDeleted: string[];
  databasesDeleted: string[];
  skipped: string[];
  errors: string[];
}

function isExcluded(name: string, excludeRunId?: string): boolean {
  if (!excludeRunId) return false;
  const own = `${LIVE_RESOURCE_PREFIX}${excludeRunId}`;
  return name === own || name.startsWith(`${own}-`);
}

function resolveAgeMs(
  name: string,
  apiCreatedIso: string | undefined,
  nowMs: number,
): number | null {
  const fromName = parseLiveResourceTimestamp(name);
  if (fromName) return nowMs - fromName.getTime();
  if (apiCreatedIso) {
    const parsed = Date.parse(apiCreatedIso);
    if (Number.isFinite(parsed)) return nowMs - parsed;
  }
  return null;
}

async function cfJson<T>(
  http: typeof fetch,
  auth: Extract<CloudflareAuth, { mode: 'api-token' }>,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${auth.apiToken}`);
  headers.set('content-type', 'application/json');
  const response = await http(`${CF_API_BASE}${path}`, {
    ...init,
    headers,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Cloudflare API ${init.method ?? 'GET'} ${path} (${response.status}): ${text.slice(0, 200)}`,
    );
  }
  const body = JSON.parse(text) as {
    success?: boolean;
    result?: T;
    errors?: { message?: string }[];
  };
  if (body.success === false) {
    throw new Error(
      `Cloudflare API ${path} failed: ${(body.errors ?? []).map((e) => e.message).join('; ')}`,
    );
  }
  return body.result as T;
}

/**
 * Reaps leftover `embassy-live-*` Workers and D1 databases on the Cloudflare
 * test account older than `maxAgeMs`. Uses the Cloudflare REST API directly
 * under `api-token` auth, or falls back to `wrangler` under legacy `profile`.
 */
export async function reapCloudflareLeftovers(
  auth: CloudflareAuth,
  options: CloudflareReapOptions = {},
): Promise<CloudflareReapResult> {
  const maxAgeMs = options.maxAgeMs ?? 60 * 60_000;
  const nowMs = options.nowMs ?? Date.now();
  const http = options.fetch ?? fetch;
  const result: CloudflareReapResult = {
    workersDeleted: [],
    databasesDeleted: [],
    skipped: [],
    errors: [],
  };

  if (auth.mode === 'api-token') {
    const account = encodeURIComponent(auth.accountId);

    // 1. Workers
    try {
      const workers =
        (await cfJson<{ id: string; created_on?: string }[]>(
          http,
          auth,
          `/accounts/${account}/workers/scripts`,
        )) ?? [];
      for (const worker of workers) {
        if (!worker.id.startsWith(LIVE_RESOURCE_PREFIX)) continue;
        if (isExcluded(worker.id, options.excludeRunId)) {
          result.skipped.push(`worker:${worker.id}`);
          continue;
        }
        const ageMs = resolveAgeMs(worker.id, worker.created_on, nowMs);
        if (ageMs === null || ageMs < maxAgeMs) {
          result.skipped.push(`worker:${worker.id}`);
          continue;
        }
        try {
          if (!options.dryRun) {
            await cfJson(
              http,
              auth,
              `/accounts/${account}/workers/scripts/${encodeURIComponent(worker.id)}`,
              { method: 'DELETE' },
            );
          }
          result.workersDeleted.push(worker.id);
          options.log?.(
            `${options.dryRun ? '[dry-run] would reap' : 'reaped'} Worker ${worker.id}`,
          );
        } catch (error) {
          result.errors.push(
            `worker ${worker.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      result.errors.push(
        `listing Workers: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // 2. D1 databases
    try {
      const databases =
        (await cfJson<{ uuid: string; name: string; created_at?: string }[]>(
          http,
          auth,
          `/accounts/${account}/d1/database?per_page=100`,
        )) ?? [];
      for (const db of databases) {
        if (!db.name.startsWith(LIVE_RESOURCE_PREFIX)) continue;
        if (isExcluded(db.name, options.excludeRunId)) {
          result.skipped.push(`d1:${db.name}`);
          continue;
        }
        const ageMs = resolveAgeMs(db.name, db.created_at, nowMs);
        if (ageMs === null || ageMs < maxAgeMs) {
          result.skipped.push(`d1:${db.name}`);
          continue;
        }
        try {
          if (!options.dryRun) {
            await cfJson(
              http,
              auth,
              `/accounts/${account}/d1/database/${encodeURIComponent(db.uuid)}`,
              { method: 'DELETE' },
            );
          }
          result.databasesDeleted.push(db.name);
          options.log?.(`${options.dryRun ? '[dry-run] would reap' : 'reaped'} D1 ${db.name}`);
        } catch (error) {
          result.errors.push(
            `d1 ${db.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      result.errors.push(
        `listing D1 databases: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return result;
  }

  // Legacy profile fallback: list D1 databases via Wrangler and delete matching Worker + D1.
  try {
    const dbs = JSON.parse(await wrangler(['d1', 'list', '--json'], auth)) as {
      name: string;
      created_at?: string;
    }[];
    for (const db of dbs) {
      if (!db.name.startsWith(LIVE_RESOURCE_PREFIX)) continue;
      if (isExcluded(db.name, options.excludeRunId)) {
        result.skipped.push(`d1:${db.name}`);
        continue;
      }
      const ageMs = resolveAgeMs(db.name, db.created_at, nowMs);
      if (ageMs === null || ageMs < maxAgeMs) {
        result.skipped.push(`d1:${db.name}`);
        continue;
      }
      if (!options.dryRun) {
        await wrangler(['delete', '--name', db.name, '--force'], auth)
          .then(() => result.workersDeleted.push(db.name))
          .catch(() => {});
        await wrangler(['d1', 'delete', db.name, '--skip-confirmation'], auth)
          .then(() => result.databasesDeleted.push(db.name))
          .catch((error: Error) => result.errors.push(`d1 ${db.name}: ${error.message}`));
      } else {
        result.workersDeleted.push(db.name);
        result.databasesDeleted.push(db.name);
      }
    }
  } catch (error) {
    result.errors.push(
      `listing D1 via wrangler: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return result;
}

export interface ProviderReapInput {
  googleAccessTokens?: string[];
  microsoftAccessToken?: string | undefined;
  runId?: string | undefined;
  excludeRunId?: string | undefined;
  olderThanMs?: number | undefined;
  nowMs?: number | undefined;
  dryRun?: boolean | undefined;
  fetch?: typeof fetch | undefined;
}

export interface ProviderReapResult {
  googleEventsDeleted: number;
  googleDocsDeleted: number;
  outlookEventsDeleted: number;
  errors: string[];
}

/** Reaps leftover seeded Google Calendar events, Drive docs, and Outlook events. */
export async function reapProviderLeftovers(input: ProviderReapInput): Promise<ProviderReapResult> {
  const result: ProviderReapResult = {
    googleEventsDeleted: 0,
    googleDocsDeleted: 0,
    outlookEventsDeleted: 0,
    errors: [],
  };
  const shared = {
    runId: input.runId,
    excludeRunId: input.excludeRunId,
    olderThanMs: input.olderThanMs,
    nowMs: input.nowMs,
    dryRun: input.dryRun,
    fetch: input.fetch,
  };

  for (const token of input.googleAccessTokens ?? []) {
    try {
      result.googleEventsDeleted += await removeSeededEvents(token, shared);
    } catch (error) {
      result.errors.push(
        `Google events: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      result.googleDocsDeleted += await removeSeededDocs(token, shared);
    } catch (error) {
      result.errors.push(`Google docs: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (input.microsoftAccessToken) {
    try {
      result.outlookEventsDeleted += await removeOutlookLeftovers(
        input.microsoftAccessToken,
        shared,
      );
    } catch (error) {
      result.errors.push(
        `Outlook events: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return result;
}

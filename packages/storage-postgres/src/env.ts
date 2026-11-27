/**
 * Where hosts put a Postgres connection string. Database integrations set
 * these themselves: Neon sets `DATABASE_URL` (through its pooler) and
 * `DATABASE_URL_UNPOOLED`; Supabase sets `POSTGRES_URL` and
 * `POSTGRES_URL_NON_POOLING`; Netlify Database sets `NETLIFY_DB_URL`. A self-hoster with another database sets
 * `DATABASE_URL`.
 */
const POOLED = ['DATABASE_URL', 'POSTGRES_URL', 'NETLIFY_DB_URL'] as const;
const DIRECT = ['DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING', ...POOLED] as const;

export interface DatabaseUrls {
  /** For requests: through the host's connection pooler when it has one. */
  pooled?: string | undefined;
  /** For migrations: a direct connection when the host offers one. */
  direct?: string | undefined;
}

function first(env: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Reads the connection strings from the environment. */
export function databaseUrls(env: Record<string, unknown>): DatabaseUrls {
  return { pooled: first(env, POOLED), direct: first(env, DIRECT) };
}

/** Says what to set when no connection string is found. */
export const NO_DATABASE =
  'No database: set DATABASE_URL (or POSTGRES_URL) to a Postgres connection string.';

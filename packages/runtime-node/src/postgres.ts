/**
 * Starting a server on Postgres from Node, as every Node adapter does: read
 * the environment, find the database, apply the migrations when asked, open
 * the database and build the server, closing the database again when the
 * build fails.
 */
import { readFileSync } from 'node:fs';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import {
  createEmbassy,
  embassyOptionsFromEnv,
  StartProblem,
  type Embassy,
  type EmbassyOptions,
  type PlatformOptions,
} from '@embassys/server';
import type { Storage } from '@embassys/storage';
import {
  databaseUrls,
  migratePostgres,
  NO_DATABASE,
  openPostgres,
} from '@embassys/storage-postgres';
import { bundledMigrations } from './migrations.ts';
import { http2Fetch } from './http2.ts';
import { publicFetch } from './public-fetch.ts';
import { postWebhook } from './webhook.ts';

/** Where the database is and how to reach it. */
export interface PostgresDatabase {
  /**
   * The pooled address for requests, and a direct one for migrations (the
   * pooled one when left out); by default `databaseUrls(env)`
   * (`DATABASE_URL` and the names hosts give it).
   */
  urls?: { pooled?: string | undefined; direct?: string | undefined } | undefined;
  /** What a failed start says when there is no address (`NO_DATABASE` by default). */
  missing?: string | undefined;
  /**
   * Apply the migrations not yet applied before opening the database, under
   * an advisory lock so instances starting together take turns; on unless
   * false, for hosts that apply them in their build or a step of their own.
   */
  migrate?: boolean | undefined;
  /** The migrations; by default the `drizzle` folder next to the running bundle. */
  migrationsFolder?: string | undefined;
  /** Reads the file a `sslrootcert=<file>` in the address names; `readFileSync` by default. */
  readFile?: ((path: string) => string) | undefined;
  /**
   * Seconds before an unused connection is closed; 60 by default. A function
   * platform that freezes the instance after a response sets it below the
   * time it keeps running, so connections do not go stale while it sleeps.
   */
  idleSeconds?: number | undefined;
  /** Makes the password for each new connection, such as an AWS IAM token. */
  password?: (() => Promise<string>) | undefined;
  /** Seconds to wait for a connection; longer for a database that resumes from a pause. */
  connectSeconds?: number | undefined;
}

/**
 * `createEmbassy`'s options, less what the environment and the database
 * give: the secret, the storage and, unless given here, the settings.
 * `platform` has Node's defaults: the global `fetch`, client metadata
 * fetched with `@better-auth/cimd/node` (public addresses only) and
 * webhooks through `postWebhook`, and Apple's push through `http2Fetch` (D143).
 */
export type NodeEmbassyOptions = Omit<
  EmbassyOptions,
  'secret' | 'previousSecret' | 'storage' | 'platform'
> & { platform?: Partial<PlatformOptions> | undefined };

export interface PostgresEmbassyOptions extends NodeEmbassyOptions {
  database?: PostgresDatabase | undefined;
  /**
   * Options made with the database's storage, for parts that keep records
   * there too; merged over the others, group by group.
   */
  withStorage?: ((storage: Storage) => NodeEmbassyOptions) | undefined;
}

/** A server on Postgres, and a way to close its database once it is done. */
export type PostgresEmbassy = Embassy & {
  /** Waits for the server's work beside requests, then closes the database. */
  close(): Promise<void>;
};

/** The groups whose fields are merged one by one; every other option is replaced. */
const GROUPS = ['platform', 'security', 'scale', 'timing', 'hooks', 'clients'] as const;

function merge(base: NodeEmbassyOptions, over: NodeEmbassyOptions): NodeEmbassyOptions {
  const merged: Record<string, unknown> = { ...base, ...over };
  for (const group of GROUPS)
    if (base[group] || over[group]) merged[group] = { ...base[group], ...over[group] };
  return merged as NodeEmbassyOptions;
}

/** Starts a server on the Postgres the environment names. */
export async function startPostgresEmbassy(
  env: Record<string, string | undefined>,
  options: PostgresEmbassyOptions = {},
): Promise<PostgresEmbassy> {
  const { database: where = {}, withStorage, ...given } = options;
  // A headless server reads the variables of the connectors it offers (D109).
  const fromEnv = embassyOptionsFromEnv(env, { connectors: given.connectors });
  const urls = where.urls ?? databaseUrls(env);
  const pooled = urls.pooled;
  if (!pooled) throw new StartProblem(where.missing ?? NO_DATABASE);
  const readFile = where.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const connection = {
    readFile,
    ...(where.password ? { password: where.password } : {}),
    ...(where.connectSeconds ? { connectSeconds: where.connectSeconds } : {}),
  };
  if (where.migrate !== false)
    await migratePostgres(
      urls.direct ?? pooled,
      where.migrationsFolder ?? bundledMigrations(),
      connection,
    );
  const database = openPostgres(pooled, { idleSeconds: where.idleSeconds ?? 60, ...connection });
  try {
    const own = withStorage ? merge(given, withStorage(database.storage)) : given;
    const { platform, ...rest } = merge({ clients: fromEnv.clients }, own);
    const embassy = await createEmbassy({
      ...fromEnv,
      ...rest,
      storage: database.storage,
      platform: {
        fetchClientMetadata: fetchClientMetadataResource,
        postWebhook,
        // Custom connectors' calls and documents, each name checked when resolved (D243).
        publicFetch,
        // Apple's push service speaks HTTP/2 only (D143).
        http2Fetch,
        ...platform,
      },
    });
    return {
      ...embassy,
      async close() {
        await embassy.idle();
        await database.close();
      },
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}

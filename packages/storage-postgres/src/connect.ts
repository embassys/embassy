import type { Storage } from '@embassys/storage';
import postgres from 'postgres';
import { createDatabase } from './index.ts';
import { postgresStorage } from './storage.ts';
import { type ReadFile, withRootCertificate } from './tls.ts';
import { connection } from './url.ts';

export interface OpenPostgresOptions {
  /** Seconds before an unused connection is closed. */
  idleSeconds: number;
  /**
   * Makes the password for each new connection, for databases that take a
   * short-lived token instead of a fixed password (AWS IAM authentication).
   */
  password?: () => Promise<string>;
  /** Seconds to wait for a connection; longer for a database that resumes from a pause. */
  connectSeconds?: number;
  /**
   * Reads the file a `sslrootcert=<file>` in the address names (`./tls.ts`).
   * Node adapters pass `readFileSync`; without it such an address is refused.
   */
  readFile?: ReadFile;
}

/**
 * `Storage` over a postgres.js client sized for a function instance that
 * handles a few requests at a time. Prepared statements are off because a
 * transaction pooler (Neon's, Supabase's) does not keep them.
 */
export function openPostgres(
  url: string,
  { idleSeconds, password, connectSeconds = 10, readFile }: OpenPostgresOptions,
): { storage: Storage; close: () => Promise<void> } {
  const tls = withRootCertificate(url, readFile);
  const { ssl } = tls;
  const { url: address, host } = connection(tls.url);
  const client = postgres(address, {
    ...(host ? { host } : {}),
    ...(password ? { password } : {}),
    ...(ssl ? { ssl } : {}),
    prepare: false,
    max: 5,
    idle_timeout: idleSeconds,
    connect_timeout: connectSeconds,
    onnotice: () => {},
  });
  return {
    storage: postgresStorage(createDatabase(client)),
    close: () => client.end({ timeout: 1 }),
  };
}

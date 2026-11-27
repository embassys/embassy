/**
 * Pausing a service while the server runs (D77), for an operator with a
 * container on the server's image and database:
 *
 *   node server.mjs paused-services                  lists what is paused
 *   node server.mjs pause-service <slug> [reason…]   pauses one, such as google_gmail
 *   node server.mjs resume-service <slug>            resumes it
 *
 * Every instance follows within 15 seconds; nothing is deployed.
 */
import { readFileSync } from 'node:fs';
import { pausedServices, pauseService, resumeService } from '@embassys/server';
import { databaseUrls, NO_DATABASE, openPostgres } from '@embassys/storage-postgres';

const readFile = (path: string) => readFileSync(path, 'utf8');

export type ServiceCommand = 'paused-services' | 'pause-service' | 'resume-service';

/** Runs one of the commands above on the database `DATABASE_URL` names and says what it did. */
export async function services(
  command: ServiceCommand,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<string> {
  const { pooled } = databaseUrls(env);
  if (!pooled) throw new Error(NO_DATABASE);
  const database = openPostgres(pooled, { idleSeconds: 5, readFile });
  try {
    const settings = database.storage.system.settings;
    if (command === 'paused-services') {
      const paused = Object.entries(await pausedServices(settings));
      if (!paused.length) return 'No service is paused.';
      return paused
        .map(([slug, { reason, at }]) => `${slug}  since ${at}${reason ? `  (${reason})` : ''}`)
        .join('\n');
    }
    const [slug, ...reason] = args;
    if (!slug) throw new Error(`Name the service: node server.mjs ${command} <slug>`);
    if (command === 'pause-service')
      return (await pauseService(settings, slug, reason.join(' ') || null))
        ? `${slug} is paused on every instance within 15 seconds.`
        : `${slug} was paused already.`;
    return (await resumeService(settings, slug))
      ? `${slug} resumes on every instance within 15 seconds.`
      : `${slug} was not paused.`;
  } finally {
    await database.close();
  }
}

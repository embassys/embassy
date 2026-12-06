/**
 * Standalone janitor / reaper CLI for leftover throwaway live-test resources:
 * Cloudflare `embassy-live-*` Workers and D1 databases, seeded Google Calendar
 * events, Drive docs, and Outlook events.
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live reap [--max-age-minutes 60] [--dry-run]
 */
import { parseArgs } from 'node:util';
import { readEnv } from './env.ts';
import { acquireGoogleTokens } from './google.ts';
import { reapCloudflareLeftovers, reapProviderLeftovers } from './janitor.ts';
import { refreshMicrosoft } from './microsoft.ts';

const { values } = parseArgs({
  options: {
    'max-age-minutes': { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const env = readEnv();
const maxAgeMinutes = values['max-age-minutes']
  ? Number(values['max-age-minutes'])
  : env.reapMaxAgeMinutes;
if (!Number.isInteger(maxAgeMinutes) || maxAgeMinutes < 0) {
  throw new Error('--max-age-minutes must be a non-negative integer');
}
const maxAgeMs = maxAgeMinutes * 60_000;
const dryRun = values['dry-run'];
const errors: string[] = [];

console.log(
  `${dryRun ? '[dry-run] ' : ''}Reaping live-test leftovers older than ${maxAgeMinutes} minute(s)…`,
);

if (env.cloudflareAuth) {
  const cf = await reapCloudflareLeftovers(env.cloudflareAuth, {
    maxAgeMs,
    dryRun,
    log: (line) => console.log(`  ${line}`),
  });
  console.log(
    `Cloudflare: ${cf.workersDeleted.length} Worker(s), ${cf.databasesDeleted.length} D1 database(s)` +
      (dryRun ? ' would be deleted' : ' deleted') +
      `, ${cf.skipped.length} skipped.`,
  );
  errors.push(...cf.errors);
} else {
  console.log('Cloudflare: skipped (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID not set).');
}

const googleTokens: string[] = [];
if (env.google) {
  googleTokens.push((await acquireGoogleTokens(env.google)).accessToken);
}
if (env.google2) {
  googleTokens.push((await acquireGoogleTokens(env.google2)).accessToken);
}
const microsoftToken = env.microsoft
  ? (await refreshMicrosoft(env.microsoft, env.microsoft.refreshToken)).accessToken
  : undefined;

if (googleTokens.length || microsoftToken) {
  const providers = await reapProviderLeftovers({
    googleAccessTokens: googleTokens,
    microsoftAccessToken: microsoftToken,
    olderThanMs: maxAgeMs,
    dryRun,
  });
  console.log(
    `Providers: ${providers.googleEventsDeleted} Google event(s), ${providers.googleDocsDeleted} Google doc(s), ` +
      `${providers.outlookEventsDeleted} Outlook event(s)` +
      (dryRun ? ' would be deleted.' : ' deleted.'),
  );
  errors.push(...providers.errors);
} else {
  console.log('Providers: skipped (no Google or Microsoft credentials configured).');
}

if (errors.length) {
  console.error(`Reap completed with errors:\n- ${errors.join('\n- ')}`);
  process.exitCode = 1;
}

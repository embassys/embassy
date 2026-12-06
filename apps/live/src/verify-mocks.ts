/**
 * Standalone command that verifies every configured live provider against its
 * local mock server (`packages/mock-<id>`), without deploying a Worker.
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live verify-mocks
 */
import { formatParityReport, type ParityReport } from '@embassys/mock-provider';
import { readEnv } from './env.ts';
import { acquireGoogleTokens } from './google.ts';
import { refreshMicrosoft } from './microsoft.ts';
import {
  verifyEchoMockParity,
  verifyGoogleMockParity,
  verifyMicrosoftMockParity,
  verifyTodoistMockParity,
} from './parity.ts';
import { createTodoistTokenStore, refreshAndPersistTodoist } from './token-store.ts';

const env = readEnv();
const reports: ParityReport[] = [];

if (env.google) {
  const google = await acquireGoogleTokens(env.google);
  reports.push(
    await verifyGoogleMockParity({
      settings: { clientId: env.google.clientId, clientSecret: env.google.clientSecret },
      accessToken: google.accessToken,
    }),
  );
} else {
  console.log('[google] skipped (LIVE_GOOGLE_* / LIVE_GOOGLE_SERVICE_ACCOUNT_JSON not set)');
}

if (env.microsoft) {
  const ms = await refreshMicrosoft(env.microsoft, env.microsoft.refreshToken);
  reports.push(
    await verifyMicrosoftMockParity({
      settings: {
        clientId: env.microsoft.clientId,
        clientSecret: env.microsoft.clientSecret,
        ...(env.microsoft.tenant ? { tenant: env.microsoft.tenant } : {}),
      },
      accessToken: ms.accessToken,
    }),
  );
} else {
  console.log('[microsoft] skipped (LIVE_MICROSOFT_* not set)');
}

if (env.todoist) {
  const settings = { clientId: env.todoist.clientId, clientSecret: env.todoist.clientSecret };
  const store = createTodoistTokenStore(env.todoist.tokenStore, {
    log: (line) => console.log(line),
  });
  const tokens = await refreshAndPersistTodoist(settings, store, fetch);
  reports.push(
    await verifyTodoistMockParity({
      settings,
      accessToken: tokens.accessToken,
    }),
  );
} else {
  console.log('[todoist] skipped (LIVE_TODOIST_* not set)');
}

reports.push(await verifyEchoMockParity());

for (const report of reports) {
  console.log(formatParityReport(report));
}

const failed = reports.filter((r) => !r.passed);
process.exitCode = failed.length > 0 ? 1 : 0;

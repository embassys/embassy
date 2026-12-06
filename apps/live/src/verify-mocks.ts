/**
 * Standalone command that verifies every configured live provider against its
 * local mock server (`packages/mock-<id>`), without deploying a Worker.
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live verify-mocks
 */
import { todoist } from '@embassys/connector-todoist';
import { formatParityReport, type ParityReport } from '@embassys/mock-provider';
import { readEnv } from './env.ts';
import { refreshGoogle } from './google.ts';
import { refreshMicrosoft } from './microsoft.ts';
import {
  verifyEchoMockParity,
  verifyGoogleMockParity,
  verifyMicrosoftMockParity,
  verifyTodoistMockParity,
} from './parity.ts';
import { storedToken, storeToken } from './todoist-token.ts';

const env = readEnv();
const reports: ParityReport[] = [];

if (env.google) {
  const google = await refreshGoogle(env.google, env.google.refreshToken);
  reports.push(
    await verifyGoogleMockParity({
      settings: { clientId: env.google.clientId, clientSecret: env.google.clientSecret },
      accessToken: google.accessToken,
    }),
  );
} else {
  console.log('[google] skipped (LIVE_GOOGLE_* not set)');
}

if (env.microsoft) {
  const ms = await refreshMicrosoft(env.microsoft, env.microsoft.refreshToken);
  reports.push(
    await verifyMicrosoftMockParity({
      settings: { clientId: env.microsoft.clientId, clientSecret: env.microsoft.clientSecret },
      accessToken: ms.accessToken,
    }),
  );
} else {
  console.log('[microsoft] skipped (LIVE_MICROSOFT_* not set)');
}

const todoistId = process.env.LIVE_TODOIST_CLIENT_ID;
const todoistSecret = process.env.LIVE_TODOIST_CLIENT_SECRET;
const todoistRefresh = storedToken();
if (todoistId && todoistSecret && todoistRefresh) {
  const settings = { clientId: todoistId, clientSecret: todoistSecret };
  const tokens = await todoist.auth.refresh({ settings, refreshToken: todoistRefresh }, fetch);
  if (tokens.refreshToken && tokens.refreshToken !== todoistRefresh) {
    storeToken(tokens.refreshToken);
  }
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

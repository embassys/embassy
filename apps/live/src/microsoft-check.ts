/**
 * Runs the Microsoft connector's own code against a real test account, no
 * server needed: refreshes its token as the server would, then reads the
 * calendar, searches mail, opens a message in full and, with `--write`, adds
 * an event and sends a message to the account itself. Prints counts and field
 * names only, never what the mail or events say.
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live microsoft-check [--write]
 */
import { ConnectorError, type Capability } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { microsoft, type MicrosoftSettings } from '@embassys/connector-microsoft';
import { formatParityReport } from '@embassys/mock-provider';
import { verifyMicrosoftMockParity } from './parity.ts';

const clientId = process.env.LIVE_MICROSOFT_CLIENT_ID;
const clientSecret = process.env.LIVE_MICROSOFT_CLIENT_SECRET;
const refreshToken = process.env.LIVE_MICROSOFT_REFRESH_TOKEN;
const tenant = process.env.LIVE_MICROSOFT_TENANT?.trim() || undefined;
if (!clientId || !clientSecret || !refreshToken) {
  console.error(
    'Set LIVE_MICROSOFT_CLIENT_ID, LIVE_MICROSOFT_CLIENT_SECRET and LIVE_MICROSOFT_REFRESH_TOKEN first (pnpm --filter @embassys/live microsoft-login gets the token).',
  );
  process.exit(1);
}
const settings: MicrosoftSettings = {
  clientId,
  clientSecret,
  ...(tenant ? { tenant } : {}),
};
const write = process.argv.includes('--write');

const tokens = await microsoft.auth.refresh({ settings, refreshToken }, fetch);
const account = await microsoft.auth.identify({ accessToken: tokens.accessToken }, fetch);
console.log(
  `Signed in as ${account.label} (tenant: ${tenant ?? 'common'}). Granted: ${tokens.scopes.join(' ') || '(not said)'}`,
);
console.log(
  tokens.refreshToken && tokens.refreshToken !== refreshToken
    ? 'Microsoft sent a new refresh token, as it does on every refresh; the old one still works for now.'
    : 'Microsoft sent no new refresh token.',
);

const context = testContext({
  settings,
  fetch,
  connector: microsoft,
  account,
  accessToken: tokens.accessToken,
});

function capability(id: string): Capability<MicrosoftSettings> {
  return microsoft.capabilities.find((c) => c.id === id) as Capability<MicrosoftSettings>;
}

async function step(name: string, run: () => Promise<string>): Promise<boolean> {
  try {
    console.log(`ok    ${name}: ${await run()}`);
    return true;
  } catch (error) {
    const reason = error instanceof ConnectorError ? `${error.reason} ${error.detail ?? ''}` : '';
    console.log(`FAIL  ${name}: ${reason || String(error)}`);
    return false;
  }
}

const read = (id: string, input: unknown) => {
  const one = capability(id);
  return one.run(context, one.input.parse(input)) as Promise<Record<string, unknown>>;
};
const results: boolean[] = [];

results.push(
  await step('read_calendar, next 30 days', async () => {
    const out = await read('calendar.events', { show_titles: true });
    const events = out.events as Record<string, unknown>[];
    return `${events.length} events; fields ${Object.keys(events[0] ?? {}).join(',') || '-'}`;
  }),
);
results.push(
  await step('read_calendar, busy times', async () => {
    const out = await read('calendar.events', { show_titles: false });
    const events = out.events as Record<string, unknown>[];
    return `${events.length} busy blocks; fields ${Object.keys(events[0] ?? {}).join(',') || '-'}`;
  }),
);
let firstMessage: string | undefined;
results.push(
  await step('read_email, a search', async () => {
    const after = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    const out = await read('email.search', { query_search: `date:[${after} TO *]`, page_size: 10 });
    const messages = out.messages as { id: string; body_text: string | null }[];
    firstMessage = messages[0]?.id;
    const bodies = messages.filter((m) => m.body_text !== null).length;
    return `${messages.length} messages, ${bodies} with text; next page ${out.next_cursor ? 'yes' : 'no'}`;
  }),
);
if (write) {
  const start = new Date(Date.now() + 7 * 86_400_000);
  start.setUTCHours(9, 0, 0, 0);
  results.push(
    await step('write_calendar', async () => {
      const out = await read('calendar.write', {
        from: start.toISOString(),
        to: new Date(start.getTime() + 30 * 60_000).toISOString(),
        title: 'Embassy live check',
        timezone: 'UTC',
      });
      return `added ${String(out.event_id).slice(0, 12)}…; delete it from the calendar`;
    }),
  );
  results.push(
    await step('send_email, to the account itself', async () => {
      const out = await read('email.send', {
        to: account.label,
        subject: 'Embassy live check',
        body: 'Sent by the Microsoft connector’s live check.',
      });
      return `sent, receipt ${String(out.message_id).slice(0, 8)}…`;
    }),
  );
}
results.push(
  await step('mock parity (@embassys/mock-microsoft)', async () => {
    const report = await verifyMicrosoftMockParity({ settings, accessToken: tokens.accessToken });
    if (!report.passed) throw new Error(formatParityReport(report));
    return `${report.endpoints.length} endpoints matched`;
  }),
);
console.log(
  firstMessage ? '' : '\nNo message in the last 90 days: send the account one and run again.',
);
process.exitCode = results.every(Boolean) ? 0 : 1;

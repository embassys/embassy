/**
 * What every adapter's tests check the same way, through the adapter's own
 * entry point: a new server set up by its admin, with a Google client saved,
 * then the flow an assistant follows, ending in read_calendar, which waits
 * for the owner since no Google account is connected. It throws naming what
 * differs, so it needs no test framework and runs in workerd too.
 */
import { smoke, type SmokeResult } from './smoke.ts';

export interface AdapterSmokeOptions {
  /** The address the adapter serves, as requests name it. */
  base: string;
  /** The deploy secret the adapter's server was started with. */
  secret: string;
  /** Calls the adapter; the global `fetch` by default, for one listening on `base`. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export async function adapterSmoke(options: AdapterSmokeOptions): Promise<SmokeResult> {
  const { base } = options;
  const call = options.fetch ?? ((input, init) => fetch(input, init));
  const home = await call(`${base}/`, { redirect: 'manual' });
  await home.body?.cancel();
  expectThat(
    home.headers.get('location') === '/app/setup',
    `before setup, / should send to /app/setup, not answer ${home.status}`,
  );
  const result = await smoke({
    base,
    signIn: { email: 'owner@example.com', password: 'owner-password' },
    setup: {
      secret: options.secret,
      // Saving the Google client rebuilds the server, as on a real one.
      google: { clientId: 'test.apps.googleusercontent.com', clientSecret: 'test' },
    },
    fetch: call,
  });
  expectThat(
    result.tools.includes('read_calendar'),
    `no read_calendar in ${result.tools.join(', ')}`,
  );
  expectThat(result.owner.email === 'owner@example.com', `the owner is ${result.owner.email}`);
  // No Google account is connected: the request waits for the owner, with where they approve it.
  const answer = result.readCalendar.structuredContent as
    | { status?: unknown; approve_url?: unknown }
    | undefined;
  expectThat(
    !result.readCalendar.isError &&
      answer?.status === 'waiting' &&
      typeof answer.approve_url === 'string' &&
      answer.approve_url.startsWith(`${base}/app/requests/`),
    `read_calendar should wait for the owner at ${base}/app/requests/…, answered ${JSON.stringify(result.readCalendar)}`,
  );
  return result;
}

function expectThat(condition: boolean, message: string): void {
  if (!condition) throw new Error(`adapter smoke: ${message}`);
}

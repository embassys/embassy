/**
 * What the Docker image's one-off commands do without a database: `run-jobs`
 * calls the URL, and `setup-database` names the settings it needs.
 */
import { expect, test } from 'vite-plus/test';
import { callJobsUrl, JOBS_SETTINGS } from '../src/jobs-url.ts';
import { SETUP_SETTINGS, setupDatabase } from '../src/setup-database.ts';

test('run-jobs posts to the URL once and accepts a run a minute ago', async () => {
  const calls: string[] = [];
  const answer = (status: number) =>
    (async (input: string | URL, init?: RequestInit) => {
      calls.push(`${init?.method} ${String(input)}`);
      return new Response(null, { status });
    }) as typeof fetch;
  const env = { EMBASSY_JOBS_URL: 'https://embassy.example.com/jobs/run' };
  expect(await callJobsUrl(env, answer(200))).toBe('The job ran.');
  expect(await callJobsUrl(env, answer(429))).toBe('The job ran less than a minute ago.');
  await expect(callJobsUrl(env, answer(502))).rejects.toThrow('/jobs/run answered 502');
  expect(calls).toEqual(Array(3).fill('POST https://embassy.example.com/jobs/run'));
  await expect(callJobsUrl({}, answer(200))).rejects.toThrow(JOBS_SETTINGS);
});

test('run-jobs sends the server’s token for its scheduler when it has one', async () => {
  let sent: string | null = null;
  const fetcher = (async (_input: string | URL, init?: RequestInit) => {
    sent = new Headers(init?.headers).get('authorization');
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  await callJobsUrl(
    { EMBASSY_JOBS_URL: 'https://embassy.example.com/jobs/run', EMBASSY_JOBS_TOKEN: 'tok-123' },
    fetcher,
  );
  expect(sent).toBe('Bearer tok-123');
});

test('setup-database names the settings it needs', async () => {
  await expect(setupDatabase({})).rejects.toThrow(SETUP_SETTINGS);
  await expect(
    setupDatabase({ DATABASE_ADMIN_URL: 'postgres://a@h/db', EMBASSY_APP_ROLE: 'embassy_app' }),
  ).rejects.toThrow(SETUP_SETTINGS);
  await expect(
    setupDatabase({
      DATABASE_ADMIN_URL: 'postgres://a@h/db',
      EMBASSY_APP_ROLE: 'Bad-Name',
      EMBASSY_APP_ROLE_PASSWORD: 'x',
    }),
  ).rejects.toThrow('role name');
});

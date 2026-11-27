/**
 * `node server.mjs run-jobs`: calls the server's `/jobs/run` once (D30) and
 * exits, for schedulers that start a container rather than call a URL (the
 * AWS ECS target's EventBridge schedule, D63).
 *
 *   EMBASSY_JOBS_URL   the server's /jobs/run, for example https://embassy.example.com/jobs/run
 *   EMBASSY_JOBS_TOKEN the server's token for its scheduler, when it has one (sent as a bearer token)
 */
export const JOBS_SETTINGS = "Set EMBASSY_JOBS_URL to the server's /jobs/run address.";

/** Posts to `EMBASSY_JOBS_URL` once and says what happened; throws naming what to fix. */
export async function callJobsUrl(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const url = env.EMBASSY_JOBS_URL?.trim();
  if (!url) throw new Error(JOBS_SETTINGS);
  const token = env.EMBASSY_JOBS_TOKEN?.trim();
  const response = await fetcher(url, {
    method: 'POST',
    // The server's own token for its scheduler, when it has one.
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    signal: AbortSignal.timeout(110_000),
  });
  await response.body?.cancel();
  // 429: it ran less than a minute ago, which is fine.
  if (response.status === 429) return 'The job ran less than a minute ago.';
  if (!response.ok) throw new Error(`/jobs/run answered ${response.status}`);
  return 'The job ran.';
}

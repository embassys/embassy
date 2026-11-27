/**
 * The scheduled job (D30): what no single request is for. Requests run it in
 * the background at most every five minutes, Cloudflare's cron and the Node
 * server's timer through `Embassy.runJobs` or the public `/jobs/run` route. It clears
 * expired rows, which reads already skip, and then resolves notifications that
 * lapsed with time and retries failed sends to phones (D59), so a late or
 * missed run only leaves rows behind and sends late.
 */
import type { Storage, SweepReport } from '@embassys/storage';
import type { Hono } from 'hono';
import { apiError } from './api.ts';

/** Rows of each kind one sweep touches. */
const BATCH = 500;
/** Sweeps per run; what is left waits for the next run. */
const ROUNDS = 10;

/** Clears what expired before `now`, a batch at a time, and says how many rows of each kind went. */
export async function runJobs(storage: Storage, now = new Date()): Promise<SweepReport> {
  const total = { ...(await storage.system.cleanup.sweep(now, BATCH)) };
  let last: SweepReport = total;
  // A full batch of any kind means more may be waiting.
  for (let round = 1; round < ROUNDS && Object.values(last).some((n) => n >= BATCH); round++) {
    last = await storage.system.cleanup.sweep(now, BATCH);
    for (const kind of Object.keys(total) as (keyof SweepReport)[]) total[kind] += last[kind];
  }
  return total;
}

/** Whether two texts are equal, taking as long whatever they hold. */
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let differs = 0;
  for (let i = 0; i < x.length; i++) differs |= x[i]! ^ y[i]!;
  return differs === 0;
}

/**
 * `/jobs/run`, for schedulers that call a URL (the Node server's timer, or a
 * deployment's own). It only does what is due, at most once a minute, and
 * answers no counts. Without `token` anyone may call it; with one (`jobsToken`,
 * `EMBASSY_JOBS_TOKEN`), only a caller sending `Authorization: Bearer <token>`.
 */
export function jobRoutes(
  app: Hono,
  {
    storage,
    run,
    token,
  }: { storage: Storage; run: () => Promise<unknown>; token?: string | undefined },
) {
  app.on(['GET', 'POST'], '/jobs/run', async (c) => {
    if (token) {
      const sent = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
      if (!(await sameText(sent, token)))
        return apiError(
          c,
          401,
          'jobs_token_required',
          'This server runs its job only for its scheduler',
        );
    }
    if ((await storage.system.rateLimits.hit('jobs', 60, new Date())) > 1)
      return apiError(c, 429, 'rate_limited', 'The job ran less than a minute ago');
    await run();
    return c.json({ status: 'ok' }, 200, { 'cache-control': 'no-store' });
  });
}

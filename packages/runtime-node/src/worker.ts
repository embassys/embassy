/**
 * A worker that runs the scheduled job on time (D61): it loops on the
 * server's `runJobs()`, which sends what is due (pushes, request emails, MCP
 * events) and clears what lapsed, and sleeps until the next thing is due,
 * never longer than `maxSleepMs`, so it also notices rows other instances
 * stored meanwhile. Several workers, and requests running the job after
 * themselves, may run at once: each part of the job claims its rows
 * atomically.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { Embassy } from '@embassys/server';

export interface WorkerOptions {
  /** The longest sleep between runs; 15 seconds by default. */
  maxSleepMs?: number | undefined;
  /** The shortest; 1 second by default, so a row due again at once does not spin the loop. */
  minSleepMs?: number | undefined;
  /** Stops the loop; it returns once the run under way ends and the server is idle. */
  signal?: AbortSignal | undefined;
  /** How the worker waits; tests pass their own. Resolves early when the signal aborts. */
  sleep?: ((ms: number, signal: AbortSignal | undefined) => Promise<void>) | undefined;
}

export const MAX_SLEEP_MS = 15_000;
export const MIN_SLEEP_MS = 1_000;
/** A run longer than this is logged as slow. */
const SLOW_MS = 10_000;

/** How long to wait before the next run, given when the next thing is due. */
export function nextSleep(
  nextDueAt: Date | null,
  now: number,
  { maxSleepMs = MAX_SLEEP_MS, minSleepMs = MIN_SLEEP_MS }: WorkerOptions = {},
): number {
  if (!nextDueAt) return maxSleepMs;
  return Math.min(maxSleepMs, Math.max(minSleepMs, nextDueAt.getTime() - now));
}

const sleepUnlessAborted = (ms: number, signal: AbortSignal | undefined) =>
  delay(ms, undefined, signal ? { signal } : {}).catch(() => undefined);

/**
 * Runs the job until `signal` aborts. A run that fails is logged and tried
 * again after `maxSleepMs`.
 */
export async function runWorker(
  embassy: Pick<Embassy, 'runJobs' | 'idle'>,
  options: WorkerOptions = {},
): Promise<void> {
  const { signal, sleep = sleepUnlessAborted } = options;
  const maxSleepMs = options.maxSleepMs ?? MAX_SLEEP_MS;
  while (!signal?.aborted) {
    let wait = maxSleepMs;
    const started = Date.now();
    try {
      const report = await embassy.runJobs();
      wait = nextSleep(report.nextDueAt, Date.now(), options);
      const took = Date.now() - started;
      if (took > SLOW_MS) console.warn('jobs took', took, 'ms');
    } catch (error) {
      console.error('jobs', error instanceof Error ? error.message : error);
    }
    if (signal?.aborted) break;
    await sleep(wait, signal);
  }
  await embassy.idle();
}

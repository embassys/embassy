/**
 * The worker loops on the job, sleeping until the next thing is due within
 * its bounds, survives a failed run, and stops when asked.
 */
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { MAX_SLEEP_MS, MIN_SLEEP_MS, nextSleep, runWorker } from '../src/worker.ts';

const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
afterEach(() => errors.mockClear());

test('the next sleep is until the next thing is due, within the bounds', () => {
  const now = Date.parse('2026-10-23T12:00:00Z');
  const at = (ms: number) => new Date(now + ms);
  expect(nextSleep(null, now)).toBe(MAX_SLEEP_MS);
  expect(nextSleep(at(4_000), now)).toBe(4_000);
  expect(nextSleep(at(-60_000), now)).toBe(MIN_SLEEP_MS);
  expect(nextSleep(at(10 * 60_000), now)).toBe(MAX_SLEEP_MS);
  expect(nextSleep(at(40_000), now, { maxSleepMs: 60_000 })).toBe(40_000);
  expect(nextSleep(at(100), now, { minSleepMs: 50 })).toBe(100);
});

test('it runs the job, sleeps as the report says, logs a failed run and stops when aborted', async () => {
  const stop = new AbortController();
  const due = [new Date(Date.now() + 3_000), null];
  let runs = 0;
  let idle = 0;
  const slept: number[] = [];
  await runWorker(
    {
      runJobs: async () => {
        runs += 1;
        if (runs === 2) throw new Error('database blip');
        return { nextDueAt: due.shift() ?? null } as never;
      },
      idle: async () => {
        idle += 1;
      },
    },
    {
      signal: stop.signal,
      maxSleepMs: 9_000,
      sleep: async (ms) => {
        slept.push(ms);
        if (slept.length === 3) stop.abort();
      },
    },
  );
  expect(runs).toBe(3);
  expect(slept[0]).toBeGreaterThan(2_000);
  expect(slept[0]).toBeLessThanOrEqual(3_000);
  // A failed run waits the longest sleep, and so does a run with nothing due.
  expect(slept.slice(1)).toEqual([9_000, 9_000]);
  expect(errors).toHaveBeenCalledWith('jobs', 'database blip');
  expect(idle).toBe(1);
});

test('an aborted signal stops it before another run', async () => {
  const stop = new AbortController();
  stop.abort();
  const runJobs = vi.fn();
  await runWorker({ runJobs, idle: async () => {} }, { signal: stop.signal });
  expect(runJobs).not.toHaveBeenCalled();
});

/**
 * Held waits (D135): a call that asked someone, or waits for a confirmation
 * or a phone's answer, is held open briefly in case the answer comes now. It
 * checks the database after 1, 2 and 4 seconds, then every 5, and the
 * database is the only truth. A deployment with many instances may pass its
 * own `Decisions` to wake a held call as soon as what it waits on is decided,
 * such as over a pub/sub channel; ids pass through it, never data.
 */
import type { Id } from '@embassys/storage';

/** Wakes held calls when what they wait on is decided. Ids only, never data. */
export interface Decisions {
  /**
   * Called after a write that decides a request, a held read or write, or a
   * phone's answer, with its id. A failure is logged; the waiters find out at
   * their next check.
   */
  announce?(id: string): Promise<void>;
  /**
   * Resolves when `id` may have changed, so the caller reads the database
   * again: at once, on its announcement, or after a while of the hook's own.
   * `pollMs` is how long plain polling would sleep now; never later than
   * `deadline` (epoch milliseconds), and at once when `signal` aborts.
   */
  waitFor(
    id: string,
    options: { pollMs: number; deadline: number; signal?: AbortSignal | undefined },
  ): Promise<void>;
}

/** How long a held wait sleeps before its checks: 1, 2 and 4 seconds, then every 5. */
const BACKOFF_MS = [1_000, 2_000, 4_000];
const THEN_MS = 5_000;

/** How long a held wait sleeps before check number `round`, counted from 0. */
export function backoffMs(round: number): number {
  return BACKOFF_MS[round] ?? THEN_MS;
}

/** Sleeps `ms`, or until `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** Plain polling over `wait`, which waits a number of milliseconds; `now` is the clock the deadline is on. */
export function sleepingDecisions(
  wait: (ms: number, signal?: AbortSignal) => Promise<void>,
  now: () => number,
): Decisions {
  return {
    waitFor: (_id, { pollMs, deadline, signal }) =>
      wait(Math.max(0, Math.min(pollMs, deadline - now())), signal),
  };
}

/** Embassy's default: nobody to tell, so a held wait just sleeps its backoff. */
export const pollingDecisions: Decisions = sleepingDecisions(sleep, () => Date.now());

/**
 * Until any of `ids` may have changed; a wait that resolves first ends the
 * others. Hooks that nobody announces to only wait, so one wait covers all.
 */
export async function waitForAny(
  decisions: Decisions,
  ids: readonly string[],
  options: { pollMs: number; deadline: number; signal?: AbortSignal | undefined },
): Promise<void> {
  if (ids.length === 1 || !decisions.announce) return decisions.waitFor(ids[0]!, options);
  const done = new AbortController();
  const stop = () => done.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race(ids.map((id) => decisions.waitFor(id, { ...options, signal: done.signal })));
  } finally {
    options.signal?.removeEventListener('abort', stop);
    done.abort();
  }
}

/**
 * Whether a call may be held open now, asked once before each held wait: the
 * deployment's limiter answers it as the `wait` kind. Left out, every call may.
 */
export type MayHold = (caller: { userId: Id<'user'>; clientId: string }) => Promise<boolean>;

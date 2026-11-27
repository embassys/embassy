/** Waking held calls (D135): the backoff, plain polling and waiting on several ids. */
import { describe, expect, test } from 'vite-plus/test';
import { backoffMs, pollingDecisions, type Decisions } from '../src/index.ts';
import { waitForAny } from '../src/decisions.ts';

describe('held waits', () => {
  test('back off from 1 second to every 5', () => {
    expect([0, 1, 2, 3, 4, 10].map(backoffMs)).toEqual([1000, 2000, 4000, 5000, 5000, 5000]);
  });

  test('plain polling never sleeps past the deadline, and an abort ends it', async () => {
    const started = Date.now();
    await pollingDecisions.waitFor('x', { pollMs: 5000, deadline: started + 20 });
    expect(Date.now() - started).toBeLessThan(1000);
    const stop = new AbortController();
    const waiting = pollingDecisions.waitFor('x', {
      pollMs: 5000,
      deadline: started + 5000,
      signal: stop.signal,
    });
    stop.abort();
    await waiting;
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('waiting on two ids ends at the first, and the other wait is told to stop', async () => {
    const ended: string[] = [];
    const decisions: Decisions = {
      announce: async () => {},
      waitFor: (id, { signal }) =>
        new Promise((resolve) => {
          if (id === 'decided') return resolve();
          signal?.addEventListener('abort', () => {
            ended.push(id);
            resolve();
          });
        }),
    };
    await waitForAny(decisions, ['open', 'decided'], { pollMs: 1000, deadline: Date.now() + 1000 });
    expect(ended).toEqual(['open']);
  });

  test('a hook nobody announces to waits once for all the ids', async () => {
    const waited: string[] = [];
    const decisions: Decisions = { waitFor: async (id) => void waited.push(id) };
    await waitForAny(decisions, ['a', 'b'], { pollMs: 1000, deadline: Date.now() + 1000 });
    expect(waited).toEqual(['a']);
  });
});

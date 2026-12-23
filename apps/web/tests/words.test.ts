// Times and ranges, each written one way: a moment ahead (deadlines, expiries,
// ends), a moment past, and which events a calendar range covers.
import './catalog';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vite-plus/test';
import { ago, day, expires, time, weekday, when } from '../app/format';
import { decideBy, decidedWords, rangeWords, WRITE_UNKNOWN } from '../app/plain';

// A Tuesday afternoon, so "tomorrow" and "within the week" fall in the same month.
const NOW = new Date(2026, 9, 27, 15, 0);
const at = (days: number, h = 0, m = 0) => new Date(2026, 9, 27 + days, h, m);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

test('a moment ahead: time today, then tomorrow, the weekday, then the date', () => {
  assert.equal(when(at(0, 18, 5)), time(at(0, 18, 5)));
  assert.equal(when(at(1, 9, 30)), 'tomorrow ' + time(at(1, 9, 30)));
  assert.equal(when(at(3, 9, 30)), weekday(at(3)) + ' ' + time(at(3, 9, 30)));
  // Midnight leaves the time out.
  assert.equal(when(at(3)), weekday(at(3)));
  assert.equal(when(at(30, 9)), `${weekday(at(30))} ${day(at(30))}`);
  assert.equal(decideBy(at(1, 9, 30).toISOString()), 'Decide by tomorrow ' + time(at(1, 9, 30)));
  assert.equal(expires(at(0, 18, 5).toISOString()), 'Expires ' + time(at(0, 18, 5)));
});

test('clock times have no leading zero', () => {
  assert.doesNotMatch(time(at(0, 13, 36)), /^0/);
  assert.doesNotMatch(time(at(0, 9, 5)), /^0/);
});

test('a moment past: minutes, hours, yesterday, the weekday, then the date', () => {
  assert.equal(ago(new Date(NOW.getTime() - 30_000).toISOString()), 'just now');
  assert.equal(ago(new Date(NOW.getTime() - 5 * 60_000).toISOString()), '5 min ago');
  assert.equal(ago(at(0, 13).toISOString()), '2 hours ago');
  assert.equal(ago(at(-1, 13).toISOString()), 'yesterday');
  assert.equal(
    ago(at(-3, 13).toISOString()),
    at(-3).toLocaleDateString(undefined, { weekday: 'long' }),
  );
  assert.equal(ago(at(-20, 13).toISOString()), day(at(-20)));
});

test('a calendar range names events, never how long access lasts', () => {
  assert.equal(rangeWords({ from: null, to: null }), 'Events from now on');
  assert.equal(rangeWords({ from: null, to: at(30) }), `Events from now until ${day(at(29))}`);
  assert.equal(rangeWords({ from: at(2), to: null }), `Events from ${day(at(2))} on`);
  assert.equal(
    rangeWords({ from: at(2), to: at(9) }),
    `Events between ${day(at(2))} and ${day(at(8))}`,
  );
  assert.equal(rangeWords({ from: at(2), to: at(3) }), `Events on ${day(at(2))}`);
});

test('a write whose outcome is not known is never called done or failed (D244)', () => {
  assert.equal(
    WRITE_UNKNOWN,
    'Sent, but we couldn’t confirm it went through. Check before trying again.',
  );
  assert.equal(decidedWords('unknown', 'Approved. It runs now.'), WRITE_UNKNOWN);
  assert.equal(
    decidedWords('running', 'Done'),
    'Approved. The assistant will finish this when it checks back.',
  );
  assert.equal(decidedWords('failed', 'Done'), 'Approved, but the action failed.');
  assert.equal(decidedWords('succeeded', 'Approved. It runs now.'), 'Approved. It runs now.');
  assert.equal(decidedWords(undefined, 'Confirmed. It runs now.'), 'Confirmed. It runs now.');
});

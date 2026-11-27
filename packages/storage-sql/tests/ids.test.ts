import { expect, test } from 'vite-plus/test';
import { uuidv7 } from '../src/ids.ts';

test('a UUIDv7 carries the time it was made in its first 48 bits', () => {
  const before = Date.now();
  const id = uuidv7();
  const after = Date.now();
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const ms = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  expect(ms).toBeGreaterThanOrEqual(before);
  // A run past 4,096 in one millisecond borrows the next ones, so allow a little.
  expect(ms).toBeLessThanOrEqual(after + 10);
});

test('each ID sorts after the one before, even within one millisecond', () => {
  const ids = Array.from({ length: 10_000 }, () => uuidv7());
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort()).toEqual(ids);
});

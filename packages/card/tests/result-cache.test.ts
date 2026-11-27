import { describe, expect, test } from 'vite-plus/test';
import { endingKey, ResultCache } from '../app/result-cache.ts';

/** A `localStorage` of its own, as one host's card storage. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
  };
}

// A permission's ID is the request_id of every read under it.
const REQUEST = '01a21dd6-2ea7-7421-88ab-feb219a0f4d1';
const FIRST_READ = '01a21ecd-3447-7341-84d2-d1f502d7cd0c';
const LATER_READ = '01a21ede-6dc3-764a-babd-e06ef48ba2d0';

describe('ended calls', () => {
  test('a new read under the same request is not shown as an earlier read that ended', () => {
    const storage = memoryStorage();
    const cache = new ResultCache(() => storage);
    // The first call's card: a held read, then released and shown.
    const first = { status: 'pending_review', request_id: REQUEST, review_id: FIRST_READ };
    cache.end([endingKey(first)], {
      status: 'succeeded',
      request_id: REQUEST,
      execution_id: FIRST_READ,
    });
    // Its replay shows how it ended, without calling the tool again.
    expect(cache.ended([endingKey(first)])).toMatchObject({
      status: 'result_unavailable',
      last_known_status: 'succeeded',
    });
    // The same search later: another read under the same permission, held again.
    const later = { status: 'pending_review', request_id: REQUEST, review_id: LATER_READ };
    expect(cache.ended([endingKey(later)])).toBeUndefined();
  });

  test('a call answered with its request only is known by its request and status', () => {
    expect(endingKey({ status: 'waiting', request_id: REQUEST })).toBe(
      `request:${REQUEST}:waiting`,
    );
    expect(endingKey({ status: 'waiting', request_id: REQUEST })).not.toBe(
      endingKey({ status: 'result_expired', request_id: REQUEST }),
    );
    expect(endingKey({ status: 'succeeded', request_id: REQUEST, execution_id: LATER_READ })).toBe(
      `execution:${LATER_READ}`,
    );
    expect(endingKey({ status: 'failed' })).toBeUndefined();
  });
});

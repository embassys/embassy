/** The client API's keyset cursors, limits and trace id (contracts/openapi.json). */
import { Hono } from 'hono';
import { describe, expect, test } from 'vite-plus/test';
import { ApiError, decodeCursor, encodeCursor, pageHeaders, pageLimit, trace } from '../src/api.ts';

describe('cursors', () => {
  test('round-trip a sort key under the same filters', async () => {
    const at = new Date('2026-10-19T08:00:00.000Z');
    const cursor = await encodeCursor([at, 'id-1', 3, null], { role: 'owner', status: 'pending' });
    expect(await decodeCursor(cursor, { status: 'pending', role: 'owner' }, 4)).toEqual([
      at,
      'id-1',
      3,
      null,
    ]);
    expect(await decodeCursor(undefined, {}, 4)).toBeNull();
  });

  test('refuse other filters, and anything malformed', async () => {
    const cursor = await encodeCursor(['a'], { role: 'owner' });
    await expect(decodeCursor(cursor, { role: 'requester' }, 1)).rejects.toMatchObject({
      status: 400,
      reason: 'cursor_mismatch',
    });
    for (const bad of ['not base64!', cursor.slice(0, 5), 'x'.repeat(3000)])
      await expect(decodeCursor(bad, { role: 'owner' }, 1)).rejects.toMatchObject({
        reason: 'cursor_invalid',
      });
    await expect(decodeCursor(cursor, { role: 'owner' }, 2)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('limits and headers', () => {
  test('a limit is a whole number in range', () => {
    expect(pageLimit(undefined, 50, 100)).toBe(50);
    expect(pageLimit('100', 50, 100)).toBe(100);
    for (const bad of ['0', '101', '2.5', 'ten'])
      expect(() => pageLimit(bad, 50, 100)).toThrowError('limit must be 1 to 100');
  });

  test('carry the next cursor and the total', () => {
    expect(pageHeaders('next', 7)).toEqual({ 'x-next-cursor': 'next', 'x-total-count': '7' });
    expect(pageHeaders(null)).toEqual({});
  });
});

describe('trace', () => {
  test('marks responses whose headers cannot change', async () => {
    const app = new Hono();
    app.use('*', trace());
    app.get('/v1/away', () => Response.redirect('https://example.com/', 302));
    const response = await app.request('/v1/away');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.com/');
    expect(response.headers.get('x-trace-id')).toMatch(/^[0-9a-f]{32}$/);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

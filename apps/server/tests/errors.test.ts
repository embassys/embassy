/** The one `onError`: what a request sends against what the server holds (D95). */
import { Hono } from 'hono';
import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { trace } from '../src/api.ts';
import { onError, parseBody, parseQuery } from '../src/errors.ts';
import type { LogFields } from '../src/log.ts';
import type { ObservedEvent } from '../src/observe.ts';
import type { Env } from '../src/principal.ts';

const stored = z.object({ window: z.object({ start: z.string() }) });

function server() {
  const lines: { event: string; fields?: LogFields }[] = [];
  const observed: ObservedEvent[] = [];
  const app = new Hono<Env>();
  app.use('*', trace());
  app.onError(
    onError({ error: (event, fields) => lines.push({ event, fields }), warn: () => {} }, (event) =>
      observed.push(event),
    ),
  );
  app.post('/v1/things', async (c) =>
    c.json(await parseBody(c, z.strictObject({ name: z.string() }))),
  );
  app.get('/v1/things', (c) => c.json(parseQuery(c, z.object({ role: z.enum(['owner']) }))));
  // A value read without parseValue, which Postgres refuses (DrizzleQueryError's cause).
  app.get('/v1/users/:name', () => {
    throw Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
        code: '22021',
      }),
    });
  });
  // A row whose stored shape no longer matches its schema.
  app.get('/v1/things/:id', (c) => c.json(stored.parse({ window: { start: 1234567 } })));
  return { app, lines, observed };
}

describe('a ZodError reaching onError', () => {
  test('from what the request sends is the caller’s: 422 with the fields', async () => {
    const { app, lines } = server();
    const body = await app.request('/v1/things', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 7 }),
    });
    expect(body.status).toBe(422);
    expect(await body.json()).toMatchObject({
      error: 'unprocessable',
      reason: 'schema_validation_failed',
      details: { errors: [{ field: 'name' }] },
    });
    const query = await app.request('/v1/things?role=nobody');
    expect(query.status).toBe(422);
    expect(await query.json()).toMatchObject({
      reason: 'schema_validation_failed',
      details: { errors: [{ field: 'role' }] },
    });
    expect(lines).toEqual([]);
  });

  test('from stored data is the server’s: logged without values, answered 500', async () => {
    const { app, lines, observed } = server();
    const response = await app.request('/v1/things/abc', { headers: { 'x-trace-id': 'trace-1' } });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'internal_error',
      reason: 'internal_error',
      message: 'something went wrong handling this request',
      trace_id: 'trace-1',
    });
    expect(lines).toEqual([
      {
        event: 'internal.invalid_data',
        fields: {
          trace_id: 'trace-1',
          route: '/v1/things/:id',
          issues: [{ path: 'window.start', code: 'invalid_type' }],
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('1234567');
    expect(observed).toEqual([{ kind: 'request_failed', method: 'GET', route: '/v1/things/:id' }]);
  });
});

describe('a NUL character, which no storage keeps in text', () => {
  test('in what parseValue reads is refused: 422 naming the field', async () => {
    const { app, lines } = server();
    const body = await app.request('/v1/things', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a\u0000b' }),
    });
    expect(body.status).toBe(422);
    expect(await body.json()).toMatchObject({
      reason: 'schema_validation_failed',
      details: { errors: [{ field: 'name', message: 'must not contain a NUL character' }] },
    });
    const query = await app.request('/v1/things?role=%00');
    expect(query.status).toBe(422);
    expect(await query.json()).toMatchObject({ details: { errors: [{ field: 'role' }] } });
    const key = await app.request('/v1/things', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ['n\u0000']: 'x' }),
    });
    expect(await key.json()).toMatchObject({ details: { errors: [{ field: 'n\u0000' }] } });
    expect(lines).toEqual([]);
  });

  test('that reaches Postgres is the caller’s: 400, not logged as the server’s failure', async () => {
    const { app, lines, observed } = server();
    const response = await app.request('/v1/users/a%00b');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      reason: 'invalid_request',
      message: 'the request contains a NUL character',
    });
    expect(lines).toEqual([]);
    expect(observed).toEqual([]);
  });
});

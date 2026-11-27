/**
 * The pieces the server is composed of (D95, D96): a signed call's body read
 * only up to its limit, the app's pages reading only while they render, the
 * order subscribers hear of a change, and the guards on path groups.
 */
import { idOf } from '@embassys/storage';
import { Hono } from 'hono';
import { describe, expect, test } from 'vite-plus/test';
import { DomainEvents, type DomainEvent } from '../src/events.ts';
import { cappedBytes } from '../src/federation-signed.ts';
import { requireUser, type Env } from '../src/principal.ts';
import { appPage } from '../src/routes/app-pages.ts';

describe('a signed call’s body', () => {
  test('is read whole up to the limit, and not past it', async () => {
    const post = (body: BodyInit, headers: Record<string, string> = {}) =>
      new Request('https://embassy.test/federation/v1/tools/x', { method: 'POST', body, headers });
    expect(new TextDecoder().decode((await cappedBytes(post('hello'), 5))!)).toBe('hello');
    expect(await cappedBytes(post('hello!'), 5)).toBeNull();
    expect(await cappedBytes(post('hi', { 'content-length': '999' }), 5)).toBeNull();
    // A stream that never ends is cut off once it passes the limit.
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(4));
      },
    });
    const request = new Request('https://embassy.test/x', {
      method: 'POST',
      body: endless,
      duplex: 'half',
    } as RequestInit);
    expect(await cappedBytes(request, 10)).toBeNull();
    expect(pulled).toBeLessThan(10);
  });
});

describe('a page rendering', () => {
  test('reads through the server as the visitor, and is refused any change', async () => {
    const handler = new Hono();
    handler.get('/v1/thing', (c) => c.json({ origin: c.req.header('origin') }));
    handler.post('/v1/thing', (c) => c.text('changed'));
    const seen: Record<string, unknown> = {};
    const page = new Hono();
    page.all('*', (c) =>
      appPage(
        c,
        {
          files: {},
          render: async (_request, app) => {
            const read = await app.api('/v1/thing', { method: 'GET' });
            seen.read = await read.json();
            const change = await app.api('/v1/thing', { method: 'POST', body: '{}' });
            seen.change = { status: change.status, body: await change.json() };
            return new Response('page');
          },
        },
        handler,
        'https://embassy.test',
      ),
    );
    expect((await page.request('/app/home')).status).toBe(200);
    expect(seen.read).toEqual({ origin: 'https://embassy.test' });
    expect(seen.change).toMatchObject({ status: 403, body: { reason: 'read_only' } });
  });
});

describe('what changed', () => {
  test('is heard by each subscriber in turn, in the order it happened', async () => {
    let chain = Promise.resolve();
    const events = new DomainEvents((task) => {
      chain = chain.then(task);
    });
    const heard: string[] = [];
    events.on(async (event) => {
      heard.push(`first ${event.type}`);
    });
    events.on(async (event) => {
      heard.push(`second ${event.type}`);
    });
    const one: DomainEvent = { type: 'permission.approved', permissionId: idOf('permission', 'p') };
    events.emit(one);
    events.emit({ type: 'reviews.changed' });
    await chain;
    expect(heard).toEqual([
      'first permission.approved',
      'second permission.approved',
      'first reviews.changed',
      'second reviews.changed',
    ]);
  });
});

describe('a guarded group of routes', () => {
  test('refuses a stranger its routes, lets the public ones and unknown addresses through', async () => {
    const app = new Hono<Env>();
    app.use('*', async (c, next) => {
      c.set('principal', null);
      await next();
    });
    app.use('/v1/*', requireUser({ public: ['/v1/open/:id'] }));
    app.get('/v1/me', (c) => c.text('me'));
    app.get('/v1/open/:id', (c) => c.text('open'));
    app.notFound((c) => c.text('none', 404));
    expect((await app.request('/v1/me')).status).toBe(401);
    expect((await app.request('/v1/open/1')).status).toBe(200);
    expect((await app.request('/v1/nothing')).status).toBe(404);
  });
});

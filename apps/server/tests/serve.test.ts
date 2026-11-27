/**
 * Serving a server before and around its start: `/health` never waits for
 * it, `/started` and `/ready` say whether it can serve (D247), and a failed start shows visitors a setting to fix or nothing more;
 * then each request goes to `embassy.fetch` with what the platform said.
 */
import { KeyringError } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { Hono } from 'hono';
import {
  createEmbassy,
  embassyOptionsFromEnv,
  READY_TIMEOUT_MS,
  serveEmbassy,
  STARTED_WAIT_MS,
  StartProblem,
  type Embassy,
  type RequestContext,
} from '../src/index.ts';
import { SECRET } from './helpers.ts';

const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
afterEach(() => errors.mockClear());

const context = { waitUntil: (_promise: Promise<unknown>) => {} };
const get = (path: string) => new Request(`https://embassy.example.com${path}`);

function fakeEmbassy(seen: RequestContext[] = []): Embassy {
  return {
    app: new Hono(),
    fetch: async (_request, given = {}) => {
      seen.push(given);
      return new Response('served');
    },
    idle: async () => {},
    runJobs: () => Promise.reject(new Error('not used')),
  };
}

test('/health answers 200 at once while the server is still starting, and starts it', async () => {
  let starts = 0;
  const serve = serveEmbassy(() => {
    starts += 1;
    return new Promise<Embassy>(() => {});
  });
  const response = await serve(get('/health'), context);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'ok' });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(starts).toBe(1);
  // A second check does not start it again.
  expect((await serve(get('/health?probe=1'), context)).status).toBe(200);
  expect(starts).toBe(1);
});

test('/health answers 200 when the start fails; the failure is logged once and the next request retries', async () => {
  const pending: Promise<unknown>[] = [];
  const keep = (promise: Promise<unknown>) => void pending.push(promise);
  let starts = 0;
  const serve = serveEmbassy(async () => {
    starts += 1;
    if (starts === 1) throw new Error('connect ECONNREFUSED 10.40.3.17:5432 (db.internal)');
    return fakeEmbassy();
  });
  expect((await serve(get('/health'), { waitUntil: keep })).status).toBe(200);
  await Promise.all(pending);
  expect(errors).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledWith('cannot start', expect.stringContaining('ECONNREFUSED'));
  const page = await serve(get('/'), context);
  expect(await page.text()).toBe('served');
  expect(starts).toBe(2);
});

test('a failed start shows the setting to fix, but never another error, which only the log has', async () => {
  const failing = (error: unknown) => serveEmbassy(() => Promise.reject(error));

  const internal = await failing(
    new Error('connect ECONNREFUSED db.internal:5432; certificate for db.internal'),
  )(get('/app'), context);
  expect(internal.status).toBe(500);
  const text = await internal.text();
  expect(text).toContain('This server cannot start.');
  expect(text).not.toMatch(/ECONNREFUSED|db\.internal|certificate/);
  expect(text).toContain("server's log");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(errors).toHaveBeenCalledWith('cannot start', expect.stringContaining('db.internal'));

  const setting = await failing(new StartProblem('No database: set DATABASE_URL.'))(
    get('/'),
    context,
  );
  expect(await setting.text()).toContain('No database: set DATABASE_URL.');

  const keyring = await failing(new KeyringError('EMBASSY_SECRET does not open this database'))(
    get('/'),
    context,
  );
  expect(await keyring.text()).toContain('EMBASSY_SECRET does not open this database');
});

test('a missing or bad deploy secret is a setting to fix', () => {
  expect(() => embassyOptionsFromEnv({})).toThrow(StartProblem);
  expect(() => embassyOptionsFromEnv({ EMBASSY_SECRET: 'short' })).toThrow(/EMBASSY_SECRET/);
});

test('each request goes to the server with what the platform said about it', async () => {
  const seen: RequestContext[] = [];
  const serve = serveEmbassy(async () => fakeEmbassy(seen));
  await serve(get('/'), { clientIp: '203.0.113.9', ...context });
  await serve(get('/'));
  expect(seen).toEqual([{ clientIp: '203.0.113.9', waitUntil: context.waitUntil }, {}]);
});

// A database and a server of its own take most of five seconds on a busy run.
test('embassy.fetch tells the app the client address, and keeps the instance running until it is idle', async () => {
  const harness = await testStorage();
  try {
    const embassy = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: { fetchClientMetadata: async () => new Response('unexpected', { status: 599 }) },
      hooks: { routes: (app, ctx) => app.get('/ip', (c) => c.text(String(ctx.clientIp(c)))) },
    });
    const kept: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void kept.push(promise);
    const ip = (context?: RequestContext) =>
      embassy.fetch(get('/ip'), context).then((response) => response.text());
    expect(await ip({ clientIp: '203.0.113.9', waitUntil })).toBe('203.0.113.9');
    expect(await ip({ clientIp: null })).toBe('null');
    expect(await ip()).toBe('null');
    await Promise.all(kept);
    expect(kept).toHaveLength(1);
  } finally {
    await harness.close();
  }
}, 20_000);

test("embassy() starts it once for a platform's scheduler, and again after a failed start", async () => {
  let starts = 0;
  const serve = serveEmbassy(async () => {
    starts += 1;
    if (starts === 1) throw new StartProblem('No database: set DATABASE_URL.');
    return fakeEmbassy();
  });
  await expect(serve.embassy()).rejects.toThrow('No database');
  const embassy = await serve.embassy();
  expect(await serve.embassy()).toBe(embassy);
  expect(starts).toBe(2);
});

describe('/started and /ready (D247)', () => {
  afterEach(() => vi.useRealTimers());
  const statusOf = async (response: Response) => [response.status, (await response.json()).status];

  test('a start still under way is 503 starting, after a bounded wait; /health stays 200', async () => {
    vi.useFakeTimers();
    const serve = serveEmbassy(() => new Promise<Embassy>(() => {}));
    const started = serve(get('/started'), context);
    const ready = serve(get('/ready'), context);
    await vi.advanceTimersByTimeAsync(STARTED_WAIT_MS);
    expect(await statusOf(await started)).toEqual([503, 'starting']);
    expect(await statusOf(await ready)).toEqual([503, 'starting']);
    expect((await serve(get('/health'), context)).status).toBe(200);
  });

  test('a failed start is 503 cannot_start, and says nothing of why', async () => {
    const serve = serveEmbassy(async () => {
      throw new Error('connect ECONNREFUSED 10.40.3.17:5432 (db.internal)');
    });
    const response = await serve(get('/started'), context);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect([response.status, body.status]).toEqual([503, 'cannot_start']);
    expect(JSON.stringify(body)).not.toContain('10.40');
  });

  test('once started, /started is 200 whatever the database; /ready reads it within its limit', async () => {
    let database: 'up' | 'down' | 'stuck' = 'up';
    const embassy: Embassy = {
      ...fakeEmbassy(),
      ready: () =>
        database === 'up'
          ? Promise.resolve()
          : database === 'down'
            ? Promise.reject(new Error('connection terminated'))
            : new Promise<void>(() => {}),
    };
    const serve = serveEmbassy(async () => embassy);
    expect(await statusOf(await serve(get('/started'), context))).toEqual([200, 'started']);
    expect(await statusOf(await serve(get('/ready'), context))).toEqual([200, 'ready']);
    database = 'down';
    expect(await statusOf(await serve(get('/ready'), context))).toEqual([
      503,
      'database_unreachable',
    ]);
    // The process stays live and started, so the platform has no reason to replace it.
    expect((await serve(get('/health'), context)).status).toBe(200);
    expect(await statusOf(await serve(get('/started'), context))).toEqual([200, 'started']);
    vi.useFakeTimers();
    database = 'stuck';
    const stuck = serve(get('/ready'), context);
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(await statusOf(await stuck)).toEqual([503, 'database_unreachable']);
  });

  test('a server of another make without ready() is ready once started', async () => {
    const serve = serveEmbassy(async () => fakeEmbassy());
    expect(await statusOf(await serve(get('/ready'), context))).toEqual([200, 'ready']);
  });

  test('a real server is ready on its database, and not once the database is gone', async () => {
    const harness = await testStorage();
    let closed = false;
    try {
      const serve = serveEmbassy(() =>
        createEmbassy({
          secret: SECRET,
          storage: harness.storage,
          platform: {
            fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
          },
        }),
      );
      expect(await statusOf(await serve(get('/ready'), context))).toEqual([200, 'ready']);
      await harness.close();
      closed = true;
      expect(await statusOf(await serve(get('/ready'), context))).toEqual([
        503,
        'database_unreachable',
      ]);
      expect(await statusOf(await serve(get('/started'), context))).toEqual([200, 'started']);
    } finally {
      if (!closed) await harness.close();
    }
  }, 30_000);
});

/**
 * The scheduled job (D30): it clears what expired, such as a sign-in that ran
 * out, and its public route runs at most once a minute; requests run it in
 * the background at most once in five minutes.
 */
import { STAND_IN_DOMAIN } from '@embassys/auth';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
const owner = new Browser(() => embassy.app);
const DAY = 24 * 3_600_000;

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
    },
  });
  await setUp(owner);
});
afterAll(() => harness.close());

test('keeps a live sign-in and deletes one that expired', async () => {
  expect((await embassy.runJobs()).sessions).toBe(0);
  expect((await owner.request('/v1/me')).status).toBe(200);

  const report = await embassy.runJobs(new Date(Date.now() + 400 * DAY));
  expect(report.sessions).toBeGreaterThan(0);
  expect(await harness.db.query.session.findMany()).toEqual([]);
  expect((await owner.request('/v1/me')).status).toBe(401);
});

test('deletes a stand-in from another server a day after it was made, if it never asked anything', async () => {
  await harness.addUser('stand-in', `ada@${STAND_IN_DOMAIN}`, { username: 'ada@alpha' });
  const standIn = idOf('user', 'stand-in');
  expect((await embassy.runJobs()).standIns).toBe(0);
  expect(await harness.storage.accounts.find(standIn)).not.toBeNull();
  expect((await embassy.runJobs(new Date(Date.now() + 2 * DAY))).standIns).toBe(1);
  expect(await harness.storage.accounts.find(standIn)).toBeNull();
});

test('anyone may run it through its route, once a minute', async () => {
  const ran = await embassy.app.request('/jobs/run', { method: 'POST' });
  expect(ran.status).toBe(200);
  expect(await ran.json()).toEqual({ status: 'ok' });
  // Schedulers may send GET.
  const again = await embassy.app.request('/jobs/run');
  expect(again.status).toBe(429);
  expect(await again.json()).toMatchObject({ reason: 'rate_limited' });
});

test('requests run it in the background, at most once in five minutes across instances', async () => {
  const instance = () =>
    createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: async () => new Response('unexpected', { status: 599 }),
        fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      },
    });
  const counted = () =>
    harness.storage.system.rateLimits.hit('jobs:after-request', 300, new Date());
  const one = await instance();
  // The first request after it starts claims the window and runs it.
  expect((await one.app.request('/v1/me')).status).toBe(401);
  await one.idle();
  expect(await counted()).toBe(2);
  // More requests on the same instance do not even look.
  expect((await one.app.request('/v1/me')).status).toBe(401);
  await one.idle();
  expect(await counted()).toBe(3);
  // Another instance looks once, finds it ran in this window and leaves it.
  const two = await instance();
  for (let i = 0; i < 2; i++) {
    expect((await two.app.request('/v1/me')).status).toBe(401);
    await two.idle();
  }
  expect(await counted()).toBe(5);
});

test('with a token, only its scheduler runs it through its route (risk S19)', async () => {
  const own = await testStorage();
  const token = 'a-token-only-the-scheduler-holds-0123456789';
  const guarded = await createEmbassy({
    secret: SECRET,
    storage: own.storage,
    jobsToken: token,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
    },
  });
  try {
    for (const authorization of [undefined, 'Bearer wrong', `Basic ${token}`]) {
      const refused = await guarded.app.request('/jobs/run', {
        method: 'POST',
        ...(authorization ? { headers: { authorization } } : {}),
      });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ reason: 'jobs_token_required' });
    }
    const ran = await guarded.app.request('/jobs/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ran.status).toBe(200);
  } finally {
    await own.close();
  }
});

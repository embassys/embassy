/** The client API's `GET /v1/access-log/days`: allowed and refused uses per local day. */
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;
const HOUR = 3_600_000;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: async () => new Response('unexpected', { status: 599 }),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
    },
  }));
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  await harness.addUser('friend', 'friend@example.com');
  const use = (hoursAgo: number, outcome: string, requesterId: string) =>
    harness.storage.system.accessLog.record({
      ownerId: idOf('user', ownerId),
      actor: 'client-1',
      requesterId: idOf('user', requesterId),
      capability: 'calendar.events',
      connectionId: null,
      outcome,
      records: null,
      at: new Date(Date.now() - hoursAgo * HOUR),
    });
  await use(0, 'ok', 'friend');
  await use(0, 'denied', 'friend');
  await use(0, 'ok', ownerId);
  await use(49, 'ok', 'friend');
  await use(24 * 40, 'ok', 'friend');
});
afterAll(() => harness.close());

async function days(query = ''): Promise<Response> {
  return owner.request(`/v1/access-log/days${query}`);
}

describe('activity by day', () => {
  test('counts the last seven days in UTC, today last', async () => {
    const response = await days();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      days: { date: string; allowed: number; refused: number }[];
    };
    expect(body.days).toHaveLength(7);
    expect(body.days.at(-1)!.date).toBe(new Date().toISOString().slice(0, 10));
    expect(body.days.at(-1)).toMatchObject({ allowed: 2, refused: 1 });
    expect(body).toMatchObject({ allowed: 3, refused: 1, people: 2, through_links: 0 });
  });

  test('one day, and as the requester', async () => {
    expect(await (await days('?days=1')).json()).toMatchObject({ allowed: 2, refused: 1 });
    expect(await (await days('?role=requester')).json()).toMatchObject({
      allowed: 1,
      refused: 0,
      people: 1,
    });
  });

  test('refuses a zone that does not exist and out-of-range days', async () => {
    const zone = await days('?tz=Mars/Olympus');
    expect(zone.status).toBe(400);
    expect(await zone.json()).toMatchObject({ reason: 'timezone_invalid' });
    expect((await days('?days=40')).status).toBe(422);
    expect((await days('?grant_id=nope')).status).toBe(422);
  });

  test('needs someone signed in', async () => {
    expect((await new Browser(() => app).request('/v1/access-log/days')).status).toBe(401);
  });
});

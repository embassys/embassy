/**
 * The calendar on the owner's phone (D19): the owner connects it, another
 * person's assistant reads it and adds an event with the same tools as a
 * Google calendar, the phone answers each ask once, and the events are kept
 * only encrypted to the assistant's handle.
 */
import { idOf } from '@embassys/storage';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  phoneSession,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const INSTALL = '0b7a43d9-4c2e-4f51-9d6e-5a8c1e3f7b20';
const FROM = '2030-03-04T00:00:00Z';
const TO = '2030-03-05T00:00:00Z';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let phone: string;
let token: string;
let device: string;

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  return new Response('unexpected', { status: 599 });
}

const call = (name: string, args: Record<string, unknown>) =>
  toolCall(() => app, token, name, args);

function fromPhone(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('x-envoy-mobile-session', phone);
  headers.set('x-envoy-install', INSTALL);
  if (init.body) headers.set('content-type', 'application/json');
  return app.request(`${BASE}${path}`, { ...init, headers });
}

type Ask = { id: string; kind: string; window: { start: string; end: string } | null };

async function openAsks(): Promise<Ask[]> {
  return ((await (await fromPhone('/v1/calendar/asks')).json()) as { asks: Ask[] }).asks;
}

function answer(ask: string, body: object) {
  return fromPhone(`/v1/calendar/asks/${ask}`, { method: 'POST', body: JSON.stringify(body) });
}

/** Answers the first ask that comes while `running` waits for it. */
async function answering<T>(running: Promise<T>, body: object): Promise<T> {
  for (let i = 0; i < 250; i++) {
    const [ask] = await openAsks();
    if (ask) {
      expect((await answer(ask.id, body)).status).toBe(204);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return running;
}

const event = (n: number, extra: object = {}) => ({
  id: `event-${n}`,
  title: `Meeting ${n}`,
  time: {
    kind: 'timed',
    start: `2030-03-04T0${n}:00:00+01:00`,
    end: `2030-03-04T0${n}:30:00+01:00`,
    timezone: 'Europe/Paris',
  },
  status: 'confirmed',
  attendees: ['Max@Example.com', 'not an address'],
  ...extra,
});

async function approve(requestId: string, extra: object = {}) {
  const approved = await owner.json(`/v1/requests/${requestId}/approve`, {
    guardrails: { before_release: false },
    connection_ids: [device],
    expiry: { mode: 'until', until: '2031-01-01T00:00:00Z' },
    ...extra,
  });
  expect(approved.status, await approved.clone().text()).toBe(201);
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, deviceWaitMs: 1500 },
  }));
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  token = await assistantToken(() => app, member, CLIENT, CALLBACK);

  phone = await phoneSession(() => app, ADMIN.email, ADMIN.password);
  const connected = await fromPhone('/v1/calendar/devices', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada’s iPhone' }),
  });
  expect(connected.status).toBe(201);
  device = ((await connected.json()) as { id: string }).id;
  const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  device = (await harness.storage.system.connections.list(idOf('user', ownerId))).find(
    (c) => c.connector === 'device-calendar',
  )!.id;
});
afterAll(() => harness.close());

describe("reading the owner's phone calendar", () => {
  let handle: string;

  test('asks the phone once the owner allows it, and pages through its one answer', async () => {
    const read = { target: 'admin', from: FROM, to: TO, show_titles: true, page_size: 2 };
    const asked = await call('read_calendar', read);
    expect(asked).toMatchObject({ status: 'waiting', stage: 'permission' });
    expect(await openAsks()).toEqual([]);
    await approve(asked.request_id as string);

    const first = await answering(call('read_calendar', read), {
      records: [event(3), event(1), event(2, { title: 'x'.repeat(2000) })],
    });
    expect(first).toMatchObject({
      status: 'succeeded',
      data: {
        records: [
          {
            id: 'event-1',
            title: 'Meeting 1',
            time: { kind: 'timed', start: '2030-03-04T00:00:00.000Z' },
            attendees: ['max@example.com'],
            account: 'Ada’s iPhone',
          },
          { id: 'event-2', title: 'x'.repeat(1024) },
        ],
        next_cursor: expect.any(String),
      },
    });
    handle = first.request_id as string;
    expect(handle).toMatch(/^[A-Za-z0-9_-]{71}$/);

    // Stored only encrypted.
    const rows = await harness.db.select().from(schema.deviceAsks);
    expect(JSON.stringify(rows)).not.toContain('Meeting');

    // The next page comes from the same answer: the phone is not asked again.
    const next = await call('read_calendar', {
      ...read,
      cursor: (first.data as { next_cursor: string }).next_cursor,
    });
    expect(next).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'event-3' }], next_cursor: null },
    });
    expect(await openAsks()).toEqual([]);
    expect(await harness.db.select().from(schema.deviceAsks)).toHaveLength(1);
  });

  test('the handle reads the same answer again, but only for the same range', async () => {
    const again = await call('read_calendar', {
      target: 'admin',
      from: FROM,
      to: TO,
      show_titles: true,
      request_id: handle,
    });
    expect(again).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'event-1' }, { id: 'event-2' }, { id: 'event-3' }] },
    });
    const other = await call('read_calendar', {
      target: 'admin',
      from: '2030-03-05T00:00:00Z',
      to: '2030-03-06T00:00:00Z',
      show_titles: true,
      request_id: handle,
    });
    expect(JSON.stringify(other)).not.toContain('event-1');
    expect(await openAsks()).toEqual([]);
  });

  test('a phone that has not answered leaves the call waiting with a handle', async () => {
    const waiting = await call('read_calendar', {
      target: 'admin',
      from: FROM,
      to: TO,
      show_titles: true,
    });
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = await openAsks();
    expect(ask).toMatchObject({ kind: 'read', window: { start: '2030-03-04T00:00:00.000Z' } });
    expect((await answer(ask!.id, { error: 'calendar_not_chosen' })).status).toBe(204);
    const refused = await call('read_calendar', {
      target: 'admin',
      from: FROM,
      to: TO,
      show_titles: true,
      request_id: waiting.request_id,
    });
    expect(JSON.stringify(refused)).toContain('calendar_not_chosen');
  });
});

describe('a read the owner checks on the phone first', () => {
  const read = {
    target: 'admin',
    from: '2030-04-01T00:00:00Z',
    to: '2030-04-02T00:00:00Z',
    show_titles: true,
  };
  let first: string;

  test('can be chosen on approving only for a calendar on a phone', async () => {
    const asked = await call('read_calendar', read);
    expect(asked).toMatchObject({ status: 'waiting', stage: 'permission' });
    first = asked.request_id as string;
    await approve(first, { guardrails: { before_release: true } });
    const grant = await owner.request('/v1/access?role=owner');
    expect(JSON.stringify(await grant.json())).toContain('"before_release":true');
  });

  test('the phone is told to show the owner the events, and says who asked', async () => {
    const waiting = await call('read_calendar', read);
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = (
      (await (await fromPhone('/v1/calendar/asks')).json()) as { asks: Record<string, unknown>[] }
    ).asks;
    expect(ask).toMatchObject({
      kind: 'read',
      review: true,
      requester: { display_name: 'Max', handle: expect.any(String) },
      assistant: 'Example Agent',
    });
    const one = await (await fromPhone(`/v1/calendar/asks/${String(ask!.id)}`)).json();
    expect(one).toMatchObject({ review: true, assistant: 'Example Agent' });

    // Approved on the phone: the phone sends the events, and the assistant gets them.
    const april = {
      kind: 'timed',
      start: '2030-04-01T09:00:00Z',
      end: '2030-04-01T10:00:00Z',
      timezone: 'UTC',
    };
    expect((await answer(String(ask!.id), { records: [event(1, { time: april })] })).status).toBe(
      204,
    );
    const released = await call('read_calendar', { ...read, request_id: waiting.request_id });
    expect(released).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'event-1' }] },
    });
  });

  test('declined on the phone, the assistant gets nothing', async () => {
    const waiting = await call('read_calendar', read);
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = await openAsks();
    expect((await answer(ask!.id, { error: 'calendar_declined' })).status).toBe(204);
    const declined = await call('read_calendar', { ...read, request_id: waiting.request_id });
    expect(JSON.stringify(declined)).toContain('calendar_declined');
    expect(JSON.stringify(declined)).not.toContain('event-1');
  });

  test("can't wait for another person's Ask me: they never see the owner's phone", async () => {
    const credentials = (await (await member.request('/v1/credentials')).json()) as {
      id: string;
      client_id: string;
    }[];
    const credential = credentials.find((c) => c.client_id === CLIENT)!.id;
    const set = await member.request(`/v1/grants/${first}/assistants/${credential}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'ask' }),
    });
    expect(set.status, await set.clone().text()).toBe(200);
    const refused = await call('read_calendar', read);
    expect(JSON.stringify(refused)).toContain('result_unavailable');
    expect(await openAsks()).toEqual([]);
    // It was set on everything the owner shares of the kind (D187): back to Allowed.
    const back = await member.request(`/v1/grants/${first}/assistants/${credential}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'allowed' }),
    });
    expect(back.status).toBe(200);
  });
});

describe("the owner's own assistant on Ask me", () => {
  test('is checked on the phone, which the owner holds', async () => {
    const own = await assistantToken(() => app, owner, CLIENT, CALLBACK);
    const read = {
      target: 'admin',
      from: '2030-05-01T00:00:00Z',
      to: '2030-05-02T00:00:00Z',
      show_titles: true,
    };
    const ownCall = (args: Record<string, unknown>) =>
      toolCall(() => app, own, 'read_calendar', args);
    // An own read is allowed at once; the phone is asked straight away.
    const first = await ownCall(read);
    expect(first).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [plain] = await openAsks();
    expect((await answer(plain!.id, { records: [] })).status).toBe(204);

    const grants = (await (await owner.request('/v1/grants?role=requester')).json()) as {
      id: string;
      owner: { id: string };
      requester: { id: string };
    }[];
    const grant = grants.find((g) => g.owner.id === g.requester.id)!;
    const credentials = (await (await owner.request('/v1/credentials')).json()) as {
      id: string;
      client_id: string;
    }[];
    const credential = credentials.find((c) => c.client_id === CLIENT)!.id;
    // Ask me first on the phone's calendar, the account this permission covers (D187).
    const access = `/v1/credentials/${credential}/data-access`;
    const settings = (await (await owner.request(access)).json()) as {
      own: { connection_id: string; kind: string; connector_slug: string }[];
    };
    const phone = settings.own.find(
      (o) => o.kind === 'calendar' && o.connector_slug === 'envoy_calendar',
    )!;
    const set = await owner.request(`${access}/own/${phone.connection_id}/calendar`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'ask' }),
    });
    expect(set.status, await set.clone().text()).toBe(200);
    void grant;

    const held = await ownCall(read);
    expect(held).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = (
      (await (await fromPhone('/v1/calendar/asks')).json()) as { asks: Record<string, unknown>[] }
    ).asks;
    expect(ask).toMatchObject({ review: true, requester: { display_name: 'Ada' } });
    const may = {
      kind: 'timed',
      start: '2030-05-01T09:00:00Z',
      end: '2030-05-01T10:00:00Z',
      timezone: 'UTC',
    };
    expect((await answer(String(ask!.id), { records: [event(4, { time: may })] })).status).toBe(
      204,
    );
    expect(await ownCall({ ...read, request_id: held.request_id })).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'event-4' }] },
    });
  });
});

describe('asks the owner does not check', () => {
  test('say so, and cannot be declined', async () => {
    const waiting = await call('read_calendar', {
      target: 'admin',
      from: FROM,
      to: TO,
      show_titles: true,
    });
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    const [ask] = (
      (await (await fromPhone('/v1/calendar/asks')).json()) as { asks: Record<string, unknown>[] }
    ).asks;
    expect(ask).toMatchObject({ review: false, requester: { display_name: 'Max' } });
    expect((await answer(String(ask!.id), { error: 'calendar_declined' })).status).toBe(422);
    expect((await answer(String(ask!.id), { error: 'calendar_unavailable' })).status).toBe(204);
  });
});

describe("adding an event to the owner's phone calendar", () => {
  const write = {
    target: 'admin',
    from: '2030-03-04T12:00:00Z',
    to: '2030-03-04T13:00:00Z',
    title: 'Lunch with Max',
    timezone: 'Europe/London',
  };

  test('the phone adds it, and a phone that is too late adds nothing', async () => {
    const asked = await call('write_calendar', write);
    expect(asked).toMatchObject({ status: 'waiting', stage: 'permission' });
    // Approving runs the write it was asked with, which asks the phone.
    await answering(approve(asked.request_id as string), { event_id: 'ios-event-1' });
    const asks = await harness.db.select().from(schema.deviceAsks);
    const ask = asks.find((a) => (a.question as { kind: string }).kind === 'create');
    expect(ask?.question).toMatchObject({
      kind: 'create',
      event: {
        title: 'Lunch with Max',
        start: '2030-03-04T12:00:00Z',
        end: '2030-03-04T13:00:00Z',
        timezone: 'Europe/London',
      },
    });
    const added = await call('write_calendar', { ...write, request_id: asked.request_id });
    expect(added).toMatchObject({
      status: 'succeeded',
      data: {
        status: 'created',
        event_id: 'ios-event-1',
        event: { title: 'Lunch with Max', time: { start: '2030-03-04T12:00:00.000Z' } },
      },
    });

    // Nobody answers this one in time: it fails, and the phone is no longer asked.
    const dinner = { ...write, title: 'Dinner', request_id: asked.request_id };
    const held = await call('write_calendar', dinner);
    expect(held).toMatchObject({ status: 'pending_review' });
    const confirmed = await owner.json(`/v1/reviews/${held.review_id as string}`, {
      approve: true,
    });
    expect(confirmed.status, await confirmed.clone().text()).toBeLessThan(300);
    expect(await call('write_calendar', dinner)).toMatchObject({
      status: 'failed',
      code: 'calendar_unavailable',
    });
    expect(await openAsks()).toEqual([]);
  });
});

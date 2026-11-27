/**
 * Where someone is, from their phone (D19): the owner connects the phone,
 * another person's assistant asks, the phone answers while the call waits or
 * later, and the answer is kept only encrypted to the assistant's handle.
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
const INSTALL = '3f1e8c52-7a43-4c4b-9a8e-2f6a0d7b1c90';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let phone: string;
let token: string;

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

/** The phone app's call, with its session and install. */
function fromPhone(path: string, init: RequestInit = {}, install: string | null = INSTALL) {
  const headers = new Headers(init.headers);
  headers.set('x-envoy-mobile-session', phone);
  if (install) headers.set('x-envoy-install', install);
  if (init.body) headers.set('content-type', 'application/json');
  return app.request(`${BASE}${path}`, { ...init, headers });
}

async function openAsks(): Promise<string[]> {
  return ((await (await fromPhone('/v1/location/asks')).json()) as { asks: string[] }).asks;
}

function answer(ask: string, latitude = 51.501) {
  return fromPhone(`/v1/location/asks/${ask}`, {
    method: 'POST',
    body: JSON.stringify({
      latitude,
      longitude: -0.1419,
      accuracy_m: 8.25,
      captured_at: new Date().toISOString(),
    }),
  });
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
  }));
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  expect(
    (
      await member.json('/v1/invites/accept', {
        token: link.split('/').at(-1),
        name: 'Max',
        password: 'member-password-1',
      })
    ).status,
  ).toBe(200);
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);

  token = await assistantToken(() => app, member, CLIENT, CALLBACK);

  // The admin signs in on their phone and connects it as their location.
  phone = await phoneSession(() => app, ADMIN.email, ADMIN.password);
  const connected = await fromPhone('/v1/location/devices', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada’s phone' }),
  });
  expect(connected.status).toBe(201);
});
afterAll(() => harness.close());

describe('reading where someone is', () => {
  let handle: string;

  test('asks the owner, then the phone, and returns waiting with a handle', async () => {
    const asked = await call('read_location', { target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting', stage: 'permission' });
    const id = asked.request_id as string;
    // Nothing is asked of the phone before the owner allows it.
    expect(await openAsks()).toEqual([]);
    // The owner sees who makes the assistant, from where its metadata came (D142).
    expect(await (await owner.request(`/v1/requests/${id}`)).json()).toMatchObject({
      agent_name: 'Example Agent',
      agent_maker: { kind: 'company', name: null, domain: 'client.example' },
    });

    const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
    const [device] = await harness.storage.system.connections.list(idOf('user', ownerId));
    expect(device).toMatchObject({ connector: 'device-location', label: 'Ada’s phone' });
    // Checking each reading first is built for a phone's calendar only.
    const checked = await owner.json(`/v1/requests/${id}/approve`, {
      connection_ids: [device!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
      guardrails: { before_release: true },
    });
    expect(checked.status).toBe(422);
    expect(await checked.json()).toMatchObject({ reason: 'review_not_available' });
    const approved = await owner.json(`/v1/requests/${id}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [device!.id],
      expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
    });
    expect(approved.status, await approved.clone().text()).toBe(201);

    const waiting = await call('read_location', { target: 'admin', request_id: id });
    expect(waiting).toMatchObject({
      status: 'waiting',
      stage: 'execution',
      terminal: false,
      message: "Waiting for Ada's device to answer.",
    });
    handle = waiting.request_id as string;
    expect(handle).toMatch(/^[A-Za-z0-9_-]{71}$/);
    // The handle follows the ask; the card's continuation passes it back.
    expect(waiting.continuation).toMatchObject({
      tool: 'read_location',
      arguments: { request_id: handle },
    });
    expect(await openAsks()).toHaveLength(1);
  });

  test('the phone answers later, and the handle gets that answer', async () => {
    const [ask] = await openAsks();
    expect((await answer(ask!)).status).toBe(204);
    expect(await openAsks()).toEqual([]);

    // Stored only encrypted: no coordinates in the database.
    const rows = await harness.db.select().from(schema.deviceAsks);
    expect(JSON.stringify(rows)).not.toContain('51.501');
    expect(rows[0]!.answer).toEqual(expect.any(String));

    const read = await call('read_location', { target: 'admin', request_id: handle });
    expect(read).toMatchObject({
      status: 'succeeded',
      data: {
        latitude: 51.501,
        longitude: -0.1419,
        accuracy_m: 8.3,
        captured_at: expect.stringMatching(/\+00:00$/),
      },
      request_id: handle,
    });
    // Again: the same answer, and the phone is not asked again.
    expect(await call('read_location', { target: 'admin', request_id: handle })).toMatchObject({
      status: 'succeeded',
      data: { latitude: 51.501 },
    });
    expect(await openAsks()).toEqual([]);

    // Activity shows each answer returned as one location found, and the
    // wait before the phone answered as nothing at all: never a failure or
    // a read that found nothing (staging E2E, 2026-10-23).
    for (const [who, role] of [
      [owner, 'owner'],
      [member, 'requester'],
    ] as const) {
      const uses = (await (await who.request(`/v1/access-log?role=${role}&limit=50`)).json()) as {
        outcome: string;
        denial_reason: string | null;
        records_returned: number;
      }[];
      expect(uses.map((u) => [u.outcome, u.denial_reason, u.records_returned])).toEqual([
        ['ok', null, 1],
        ['ok', null, 1],
      ]);
    }
  });

  test('without the handle it asks the phone anew', async () => {
    const again = await call('read_location', { target: 'admin' });
    expect(again).toMatchObject({ status: 'waiting', stage: 'execution' });
    expect(again.request_id).not.toBe(handle);
    expect(await openAsks()).toHaveLength(1);
  });

  test('a handed-on or damaged handle reads nothing', async () => {
    const damaged = `${handle.slice(0, -2)}${handle.endsWith('AA') ? 'BB' : 'AA'}`;
    const refused = await call('read_location', { target: 'admin', request_id: damaged });
    expect(JSON.stringify(refused)).not.toContain('51.501');
  });

  test('ending the permission deletes what the phone answered', async () => {
    const grants = (await (await member.request('/v1/access?role=requester')).json()) as {
      grants: { grant_id: string }[];
    };
    const id = grants.grants[0]!.grant_id;
    expect((await member.json(`/v1/grants/${id}/revoke`, {})).status).toBe(200);
    expect(await harness.db.select().from(schema.deviceAsks)).toEqual([]);
    const after = await call('read_location', { target: 'admin', request_id: handle });
    expect(JSON.stringify(after)).not.toContain('51.501');
  });
});

describe('sharing where someone is, for a week at most (D141)', () => {
  let grantId: string;

  test('approving forever, or past a week, gives a week', async () => {
    const asked = await call('read_location', { target: 'admin' });
    const id = asked.request_id as string;
    const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
    const [device] = await harness.storage.system.connections.list(idOf('user', ownerId));
    const approved = await owner.json(`/v1/requests/${id}/approve`, {
      guardrails: { before_release: false },
      connection_ids: [device!.id],
      expiry: { mode: 'forever' },
    });
    expect(approved.status, await approved.clone().text()).toBe(201);
    const grants = (await (await member.request('/v1/access?role=requester')).json()) as {
      grants: { grant_id: string; status: string; valid_until: string | null }[];
    };
    const live = grants.grants.find((g) => g.status === 'active')!;
    grantId = live.grant_id;
    const week = Date.now() + 7 * 86_400_000;
    expect(new Date(live.valid_until!).getTime()).toBeLessThanOrEqual(week);
    expect(new Date(live.valid_until!).getTime()).toBeGreaterThan(week - 60_000);
  });

  test('the catalog serves the location contract as lasting a week at most', async () => {
    const template = (await (await owner.request('/v1/templates/location.read@1')).json()) as {
      max_validity_days: number;
    };
    expect(template.max_validity_days).toBe(7);
  });

  test('the holder cannot ask for more than a week', async () => {
    const longer = await member.json(`/v1/grants/${grantId}/extend`, { validity_days: 30 });
    expect(longer.status).toBe(422);
    expect(await longer.json()).toMatchObject({ reason: 'validity_too_long' });
  });

  test('only the owner ends it quietly', async () => {
    const refused = await member.json(`/v1/grants/${grantId}/end-quietly`, {});
    expect(refused.status).toBe(403);
  });

  test('ending it quietly reads to the holder as ended by time, and forgets the answers', async () => {
    const waiting = await call('read_location', { target: 'admin' });
    expect(waiting).toMatchObject({ status: 'waiting', stage: 'execution' });
    expect(await openAsks()).toHaveLength(1);

    const ended = await owner.json(`/v1/grants/${grantId}/end-quietly`, {});
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await harness.db.select().from(schema.deviceAsks)).toEqual([]);

    const seen = (await (await member.request(`/v1/grants/${grantId}`)).json()) as {
      status: string;
      revoke_reason: string | null;
      revoked_at: string | null;
    };
    expect(seen).toMatchObject({ status: 'expired', revoke_reason: null, revoked_at: null });
    // Again answers as it ended.
    expect((await owner.json(`/v1/grants/${grantId}/end-quietly`, {})).status).toBe(409);
    // A new reading is asked of the owner again, not the phone.
    const again = await call('read_location', { target: 'admin' });
    expect(again).toMatchObject({ status: 'waiting', stage: 'permission' });
    expect(await openAsks()).toEqual([]);
  });
});

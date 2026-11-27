/**
 * Calls held open for an answer (D135): the limiter is asked before each
 * hold (`wait`), and a deployment's `scale.decisions` hears each decision and
 * wakes the call held on it, here over a fake channel in memory.
 */
import type { Decisions, LimitedCall } from '@embassys/core';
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
  setUp,
  SECRET,
  toolCall,
} from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const INSTALL = '3f1e8c52-7a43-4c4b-9a8e-2f6a0d7b1c90';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);

/** The `wait` calls the limiter was asked, and whether it refuses them. */
const waits: LimitedCall[] = [];
let refuseWaits = false;

/** What was announced, and the waiters woken by it: one instance's share of a pub/sub channel. */
const announced: string[] = [];
const waiters = new Map<string, () => void>();
let held: (id: string) => void = () => {};
const decisions: Decisions = {
  announce: async (id) => {
    announced.push(id);
    waiters.get(id)?.();
  },
  waitFor: (id, { deadline, signal }) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, deadline - Date.now());
      signal?.addEventListener('abort', done, { once: true });
      waiters.set(id, done);
      held(id);
    }),
};

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.url === CLIENT)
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

/** A member who signed in and connected an assistant: its token and their ID. */
async function member(email: string): Promise<{ token: string; id: string }> {
  const browser = new Browser(() => app);
  const link = await linkOf(await owner.json('/v1/admin/invites', { email, role: 'member' }));
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: email.split('@')[0],
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  const id = ((await (await browser.request('/v1/me')).json()) as { id: string }).id;
  return { token: await assistantToken(() => app, browser, CLIENT, CALLBACK), id };
}

beforeAll(async () => {
  harness = await testStorage();
  const embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
    },
    timing: { requestWaitMs: 10_000, deviceWaitMs: 0 },
    security: {
      throttle: (call) => {
        if (call.kind !== 'wait') return null;
        waits.push(call);
        return refuseWaits ? 30 : null;
      },
    },
    scale: { decisions },
  });
  app = embassy.app;
  await setUp(owner);
  // The admin's phone answers `read_location`, which others ask for.
  const session = await phoneSession(() => app, ADMIN.email, ADMIN.password);
  const connected = await app.request(`${BASE}/v1/location/devices`, {
    method: 'POST',
    headers: {
      'x-envoy-mobile-session': session,
      'x-envoy-install': INSTALL,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'Ada’s phone' }),
  });
  expect(connected.status).toBe(201);
});
afterAll(() => harness.close());

describe('held waits', () => {
  test('a hold the limiter refuses answers waiting at once', async () => {
    const max = await member('max@example.com');
    refuseWaits = true;
    const started = Date.now();
    const waiting = await toolCall(() => app, max.token, 'read_location', { target: 'admin' });
    refuseWaits = false;
    expect(waiting).toMatchObject({ status: 'waiting' });
    // The first check would come after a second.
    expect(Date.now() - started).toBeLessThan(1000);
    expect(waits).toEqual([{ kind: 'wait', userId: max.id, clientId: CLIENT, server: null }]);
  });

  test('a decision is announced and wakes the call held on it', async () => {
    const lee = await member('lee@example.com');
    const asked = new Promise<string>((resolve) => (held = resolve));
    const call = toolCall(() => app, lee.token, 'read_location', { target: 'admin' });
    const id = await asked;
    const started = Date.now();
    expect((await owner.json(`/v1/requests/${id}/deny`, {})).status).toBe(200);
    expect(await call).toMatchObject({ status: 'declined' });
    // Woken by the announcement, not by the next check a second later.
    expect(Date.now() - started).toBeLessThan(900);
    expect(announced).toContain(id);
  });
});

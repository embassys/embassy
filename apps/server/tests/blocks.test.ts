/**
 * Blocking someone on the same server (D144): neither can ask the other
 * while it stands, whoever blocked, and the one asking is told only that
 * nobody has that name. Reporting needs the server to have joined Embassys.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import { assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
let ownerToken: string;
let memberToken: string;
let ownerHandle: string;

async function metadata(input: Request | string | URL): Promise<Response> {
  if (new Request(input).url !== CLIENT) return new Response('unexpected', { status: 599 });
  return Response.json({
    client_id: CLIENT,
    client_name: 'Example Agent',
    redirect_uris: [CALLBACK],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
}

/** What an assistant is told when it asks for someone's calendar: its refusal, if any. */
async function asks(token: string, target: string) {
  const result = await toolCall(() => app, token, 'read_calendar', { target, show_titles: true });
  return { refused: 'error' in result, error: result.error, status: result.status, result };
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }),
    storage: harness.storage,
    platform: { fetch: metadata, fetchClientMetadata: metadata, clientIp: () => 'client' },
    timing: { requestWaitMs: 0 },
  }));
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  const accepted = await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect(accepted.status).toBe(200);
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  ownerToken = await assistantToken(() => app, owner, CLIENT, CALLBACK);
  memberToken = await assistantToken(() => app, member, CLIENT, CALLBACK);
  ownerHandle = ((await (await owner.request('/v1/me')).json()) as { handle: string }).handle;
});
afterAll(() => harness.close());

describe('blocking someone on this server', () => {
  test('neither can ask the other, and each is told only that nobody has that name', async () => {
    expect((await asks(memberToken, ownerHandle)).status).toBe('waiting');
    expect((await owner.json('/v1/blocks', { handle: 'max' })).status).toBe(201);
    for (const [token, target] of [
      [memberToken, ownerHandle],
      [ownerToken, 'max'],
      [ownerToken, 'max@example.com'],
    ] as const) {
      const asked = await asks(token, target);
      expect(asked.refused, JSON.stringify(asked.result)).toBe(true);
      expect(asked.error).toBe('target_not_found');
    }
    // Max's request ended with the block, as one left unanswered does.
    const waiting = (await (
      await owner.request('/v1/requests?role=owner&status=pending')
    ).json()) as unknown[];
    expect(waiting).toEqual([]);
  });

  test('unblocking lets them ask again', async () => {
    const [{ id }] = (await (await owner.request('/v1/blocks')).json()) as [{ id: string }];
    expect((await owner.request(`/v1/blocks/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await asks(memberToken, ownerHandle)).status).toBe('waiting');
  });

  test('another server can be blocked only once this one has joined, and reports need it too', async () => {
    expect((await member.json('/v1/blocks', { handle: 'bob@acme' })).status).toBe(404);
    const report = await member.json('/v1/reports', { handle: ownerHandle, category: 'spam' });
    expect(report.status).toBe(503);
    expect(await report.json()).toMatchObject({ reason: 'reports_unavailable' });
  });
});

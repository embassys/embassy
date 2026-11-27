/**
 * An assistant asking an email address nobody on the server has: refused,
 * unless the code that built the server adds the person (`unknownEmail`).
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, type EmbassyHooks } from '../src/index.ts';
import { assistantToken, Browser, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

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

/** A server built with these hooks, and its admin's assistant. */
async function server(hooks?: EmbassyHooks) {
  const harness = await testStorage();
  const { app } = await createEmbassy({
    secret: SECRET,
    hooks,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
  });
  const admin = new Browser(() => app);
  await setUp(admin);
  // Gmail set up, so a request for it waits for the person asked (D155).
  await admin.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  const token = await assistantToken(() => app, admin, CLIENT, CALLBACK);
  const ask = (target: string) =>
    toolCall(() => app as Hono, token, 'read_email', { target, query_search: 'invoice' });
  return { harness, app, ask };
}

describe('asking an email address with no account', () => {
  let plain: Awaited<ReturnType<typeof server>>;
  let hooked: Awaited<ReturnType<typeof server>>;
  const seen: { email: string; asker: string }[] = [];

  beforeAll(async () => {
    plain = await server();
    hooked = await server({
      onUnknownEmail: async ({ email, asker }, ctx) => {
        seen.push({ email, asker: asker.email });
        return email.endsWith('@allowed.example') ? ctx.people.add(email) : null;
      },
    });
  });
  afterAll(async () => {
    await plain.harness.close();
    await hooked.harness.close();
  });

  test('is refused on a server without the hook', async () => {
    expect(JSON.stringify(await plain.ask('new@allowed.example'))).toContain('target_not_found');
  });

  test('asks the person the hook adds, who has no password', async () => {
    const asked = await hooked.ask('New@Allowed.example');
    expect(asked).toMatchObject({ status: 'waiting', owner: { handle: expect.any(String) } });
    expect(seen).toEqual([{ email: 'new@allowed.example', asker: 'admin@example.com' }]);
    // Asked again, the person is found and the hook is not called.
    expect(await hooked.ask('new@allowed.example')).toMatchObject({
      status: 'waiting',
      request_id: asked.request_id,
    });
    expect(seen).toHaveLength(1);
    const signIn = await new Browser(() => hooked.app).signIn('new@allowed.example', 'whatever-1');
    expect(signIn.status).not.toBe(200);
  });

  test('is refused when the hook says no, and a username never reaches it', async () => {
    expect(JSON.stringify(await hooked.ask('someone@other.example'))).toContain('target_not_found');
    expect(JSON.stringify(await hooked.ask('nobody_here'))).toContain('target_not_found');
    expect(seen.map((s) => s.email)).toEqual(['new@allowed.example', 'someone@other.example']);
  });
});

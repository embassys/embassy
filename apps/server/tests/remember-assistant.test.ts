/**
 * An assistant remembered from code (D79): listed as the person's before it
 * signs in, and its sign-in asks for consent and lands in the same entry.
 */
import { idOf } from '@embassys/storage';
import { AccountError, createAuth } from '@embassys/auth';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { assistantToken, BASE, Browser, SECRET, setUp } from './helpers.ts';

const CIMD_CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
let ownerId: string;
const owner = new Browser(() => app);

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.href === CIMD_CLIENT)
    return Response.json({
      client_id: CIMD_CLIENT,
      client_name: 'Example Agent',
      client_uri: 'https://client.example',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  return new Response('unexpected', { status: 599 });
}

/** What code that brings people over uses: Embassy's auth on the same database. */
const auth = () =>
  createAuth({
    publicUrl: BASE,
    secret: SECRET,
    storage: harness.storage,
    fetchClientMetadata: outbound,
  });

type Listed = {
  id: string;
  name: string;
  client_id: string;
  revoked_at: string | null;
  created_at: string;
};
const listed = async () => (await (await owner.request('/v1/credentials')).json()) as Listed[];

beforeAll(async () => {
  harness = await testStorage();
  const embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  });
  app = embassy.app;
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
});
afterAll(() => harness.close());

describe('an assistant remembered from code (D79)', () => {
  test('is listed under its name before it signs in, once', async () => {
    const allowedAt = new Date('2026-09-01T10:00:00Z');
    expect(
      await auth().accounts.rememberAssistant(idOf('user', ownerId), CIMD_CLIENT, allowedAt),
    ).toBe('remembered');
    expect(
      await auth().accounts.rememberAssistant(idOf('user', ownerId), CIMD_CLIENT, new Date()),
    ).toBe('already');
    expect(await listed()).toEqual([
      expect.objectContaining({
        name: 'Example Agent',
        client_id: CIMD_CLIENT,
        revoked_at: null,
        created_at: allowedAt.toISOString(),
      }),
    ]);
  });

  test('signs in through the consent page into the same entry', async () => {
    const [before] = await listed();
    // `assistantToken` fails unless the authorize step goes to the consent page.
    const token = await assistantToken(() => app, owner, CIMD_CLIENT, CALLBACK);
    expect(token).toBeTruthy();
    const after = await listed();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before!.id);
  });

  test('another server’s registered client is not found; an unknown account is refused', async () => {
    expect(
      await auth().accounts.rememberAssistant(
        idOf('user', ownerId),
        'dcr-client-from-elsewhere',
        new Date(),
      ),
    ).toBe('not_found');
    await expect(
      auth().accounts.rememberAssistant(idOf('user', crypto.randomUUID()), CIMD_CLIENT, new Date()),
    ).rejects.toBeInstanceOf(AccountError);
  });
});

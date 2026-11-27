/**
 * The most a request body may hold (D130): checked before anything reads it,
 * a deployment's own routes included, with or without `Content-Length`.
 */
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { MAX_API_BODY, MAX_BODY } from '../src/body-limit.ts';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { SECRET } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
/** What the deployment's own route read. */
let read = 0;

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: async () => new Response('unexpected', { status: 599 }) },
    hooks: {
      routes: (app) =>
        app.post('/own', async (c) => {
          read = (await c.req.arrayBuffer()).byteLength;
          return c.text('read');
        }),
    },
  });
});

afterAll(() => harness.close());

const post = (path: string, size: number, stream = false) => {
  const bytes = new Uint8Array(size).fill(0x20);
  const body = stream
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < size; at += 16 * 1024)
            controller.enqueue(bytes.subarray(at, at + 16 * 1024));
          controller.close();
        },
      })
    : bytes;
  return embassy.fetch(
    new Request(`https://embassy.example.com${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit),
  );
};

describe('a request body', () => {
  test('over 64 KiB is refused on signing in, registering a client and the forms', async () => {
    for (const path of ['/api/auth/oauth2/register', '/api/auth/sign-in/email', '/setup']) {
      const response = await post(path, MAX_BODY + 1);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        error: 'payload_too_large',
        reason: 'body_too_large',
      });
    }
  });

  test('over its limit is refused when sent without Content-Length, before the route reads it', async () => {
    read = 0;
    expect((await post('/own', MAX_BODY + 1, true)).status).toBe(413);
    expect(read).toBe(0);
    expect((await post('/own', MAX_BODY, true)).status).toBe(200);
    expect(read).toBe(MAX_BODY);
  });

  test('up to 2 MiB reaches /mcp, /v1 and federation, and no more', async () => {
    for (const path of ['/mcp', '/v1/me', '/federation/v1/tools/read_email']) {
      expect((await post(path, MAX_BODY + 1)).status).not.toBe(413);
      expect((await post(path, MAX_API_BODY + 1)).status).toBe(413);
      expect((await post(path, MAX_API_BODY + 1, true)).status).toBe(413);
    }
  });
});

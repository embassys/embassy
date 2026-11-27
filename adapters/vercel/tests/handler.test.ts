/**
 * The Vercel function behind Node's HTTP server, on PGlite with the real
 * migrations: start-up errors, the forwarded protocol, and the whole flow
 * Claude and ChatGPT follow, ending in read_calendar.
 */
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { platformFetchClientMetadata } from '@embassys/auth';
import { createEmbassy, embassyOptionsFromEnv, type Embassy } from '@embassys/server';
import { adapterSmoke } from '@embassys/server/testing';
import { postgresStorage } from '@embassys/storage-postgres';
import { testDatabase } from '@embassys/storage-postgres/testing';
import { Hono } from 'hono';
import { afterEach, expect, test } from 'vite-plus/test';
import { nodeHandler, type NodeHandlerOptions } from '@embassys/runtime-node';

const SECRET = 'vercel-test-deploy-secret-0123456789abcdefghij';

const servers: Server[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Serves the handler on a free local port and returns its address. */
async function serve(options: NodeHandlerOptions): Promise<string> {
  const server = createServer(nodeHandler(options));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A GET with a Host header of its own, which fetch() does not send. */
function get(base: string, path: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    request(`${base}${path}`, { headers }, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve(body));
    })
      .on('error', reject)
      .end();
  });
}

const echo = async (): Promise<Embassy> => ({
  app: new Hono(),
  fetch: async (request) => new Response(request.url),
  idle: async () => {},
  runJobs: () => Promise.reject(new Error('not used')),
});

test('a start that fails names the problem, and the next request starts again', async () => {
  let attempts = 0;
  const base = await serve({
    start: async () => {
      attempts += 1;
      if (attempts === 1) return embassyOptionsFromEnv({}) as never;
      return echo();
    },
    waitUntil: () => {},
  });
  const failed = await fetch(`${base}/`);
  expect(failed.status).toBe(500);
  expect(await failed.text()).toContain('EMBASSY_SECRET is missing');
  expect(await (await fetch(`${base}/`)).text()).toBe(`${base}/`);
  expect(attempts).toBe(2);
});

test('the server sees https when the platform says it ended TLS', async () => {
  const base = await serve({ start: echo, waitUntil: () => {} });
  const forwarded = await get(base, '/setup?x=1', {
    'x-forwarded-proto': 'https',
    host: 'embassy.example',
  });
  expect(forwarded).toBe('https://embassy.example/setup?x=1');
  expect(await (await fetch(`${base}/setup`)).text()).toBe(`${base}/setup`);
});

test('the admin sets it up, then an assistant registers, gets a token and calls read_calendar', async () => {
  const { db, close } = await testDatabase();
  cleanups.push(close);
  const waited: Promise<unknown>[] = [];
  const base = await serve({
    start: () =>
      createEmbassy({
        secret: SECRET,
        storage: postgresStorage(db),
        platform: { fetchClientMetadata: platformFetchClientMetadata() },
      }),
    waitUntil: (promise) => waited.push(promise),
  });

  await adapterSmoke({ base, secret: SECRET });
  expect(waited.length).toBeGreaterThan(0);
  await Promise.all(waited);
});

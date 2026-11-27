/**
 * The Node handler gives the server each request's client address: the
 * connection's, the one a proxy on a private address added, or the one the
 * adapter reads.
 */
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Embassy } from '@embassys/server';
import { Hono } from 'hono';
import { afterEach, expect, test } from 'vite-plus/test';
import { nodeHandler, type NodeHandlerOptions } from '../src/handler.ts';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
});

const echoIp = async (): Promise<Embassy> => ({
  app: new Hono(),
  fetch: async (_request, context = {}) => new Response(String(context.clientIp)),
  idle: async () => {},
  runJobs: () => Promise.reject(new Error('not used')),
});

async function serve(options: Partial<NodeHandlerOptions> = {}): Promise<string> {
  const server = createServer(nodeHandler({ start: echoIp, ...options }));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A GET with headers fetch() would not send as given. */
function get(url: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    request(url, { headers }, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve(body));
    })
      .on('error', reject)
      .end();
  });
}

test("the server gets the connection's address, or the one the proxy in front added", async () => {
  const base = await serve();
  expect(await get(`${base}/`)).toBe('127.0.0.1');
  // The connection comes from a loopback address, so the last entry is the proxy's.
  expect(await get(`${base}/`, { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' })).toBe(
    '203.0.113.9',
  );
});

test('an adapter may read the address from a header its platform sets', async () => {
  const base = await serve({ clientIp: (request) => request.headers.get('x-real-ip') });
  expect(await get(`${base}/`, { 'x-real-ip': '203.0.113.7' })).toBe('203.0.113.7');
  expect(await get(`${base}/`)).toBe('null');
});

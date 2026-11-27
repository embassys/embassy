/** The HTTP/2 `fetch` Apple's push service needs (D143), against a local HTTP/2 server. */
import { createServer, type Http2Server, type ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { http2Fetch } from '../src/http2.ts';

let server: Http2Server;
let origin: string;
// The client keeps its connection for five idle minutes (D143), so the server ends them itself.
const open = new Set<ServerHttp2Session>();
const seen: { method: string; path: string; topic: string | undefined; body: string }[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      seen.push({
        method: request.method,
        path: request.url,
        topic: request.headers['apns-topic'] as string | undefined,
        body,
      });
      if (request.url.endsWith('/gone')) {
        response.writeHead(410, { 'content-type': 'application/json', 'apns-id': 'x' });
        response.end(JSON.stringify({ reason: 'Unregistered' }));
      } else {
        response.writeHead(200);
        response.end();
      }
    });
  });
  server.on('session', (session) => {
    open.add(session);
    session.on('close', () => open.delete(session));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const session of open) session.destroy();
    }),
);

test('sends the method, path, headers and body, and reads the answer', async () => {
  const ok = await http2Fetch(`${origin}/3/device/abc`, {
    method: 'POST',
    headers: { 'apns-topic': 'ai.embassys.app' },
    body: '{"aps":{}}',
  });
  expect(ok.status).toBe(200);
  const gone = await http2Fetch(`${origin}/3/device/gone`, { method: 'POST', body: '{}' });
  expect(gone.status).toBe(410);
  expect(gone.headers.get('apns-id')).toBe('x');
  expect(await gone.json()).toEqual({ reason: 'Unregistered' });
  expect(seen[0]).toEqual({
    method: 'POST',
    path: '/3/device/abc',
    topic: 'ai.embassys.app',
    body: '{"aps":{}}',
  });
});

test('a server that is not there is an error, as fetch reports one', async () => {
  await expect(http2Fetch('http://127.0.0.1:1/3/device/abc', { method: 'POST' })).rejects.toThrow();
});

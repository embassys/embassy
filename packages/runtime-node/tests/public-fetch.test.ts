import { createServer, type Server } from 'node:http';
import type { LookupAddress } from 'node:dns';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { checkedLookup, publicFetch, publicFetchWith } from '../src/public-fetch.ts';

const v4 = (address: string): LookupAddress => ({ address, family: 4 });

function looked(lookup: ReturnType<typeof checkedLookup>, all = true) {
  return new Promise<{ error: Error | null; addresses: unknown }>((resolve) =>
    lookup('api.example.com', { all }, (error, addresses) =>
      resolve({ error, addresses: error ? null : addresses }),
    ),
  );
}

describe('calls to addresses someone else chose, from Node (D243)', () => {
  test('a name with any private address is refused, whatever else it has', async () => {
    const mixed = checkedLookup(async () => [v4('93.184.215.14'), v4('10.0.0.5')]);
    expect((await looked(mixed)).error).toMatchObject({ name: 'BlockedAddress' });
    const metadata = checkedLookup(async () => [v4('169.254.169.254')]);
    expect((await looked(metadata)).error).toMatchObject({ name: 'BlockedAddress' });
    const six = checkedLookup(async () => [{ address: 'fd00::1', family: 6 }]);
    expect((await looked(six)).error).toMatchObject({ name: 'BlockedAddress' });
    const none = checkedLookup(async () => []);
    expect((await looked(none)).error).toMatchObject({ name: 'BlockedAddress' });
  });

  test('the socket gets only the addresses checked', async () => {
    const lookup = checkedLookup(async () => [v4('93.184.215.14'), v4('93.184.215.15')]);
    expect(await looked(lookup)).toEqual({
      error: null,
      addresses: [v4('93.184.215.14'), v4('93.184.215.15')],
    });
    expect((await looked(lookup, false)).addresses).toBe('93.184.215.14');
  });

  test('localhost and private address literals are refused before connecting', async () => {
    for (const url of [
      'https://localhost/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.1.2.3/',
      'https://[::ffff:10.0.0.1]/',
    ])
      await expect(publicFetch(url), url).rejects.toSatisfy((error: Error) =>
        [error.name, (error.cause as Error | undefined)?.name].includes('BlockedAddress'),
      );
  });

  describe('against a server on this machine', () => {
    let server: Server;
    let port = 0;
    const hosts: (string | undefined)[] = [];
    const bodies: string[] = [];
    beforeAll(async () => {
      server = createServer((request, response) => {
        hosts.push(request.headers.host);
        let body = '';
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => {
          const xCall = Array.isArray(request.headers['x-call'])
            ? request.headers['x-call'].join(',')
            : (request.headers['x-call'] ?? '');
          bodies.push(`${request.method ?? ''} ${xCall} ${body}`);
          // A new connection for every call, so each is resolved again.
          response.setHeader('connection', 'close');
          response.setHeader('x-answer', 'yes');
          response.end('ok');
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

    test('a name that turns private on its next lookup (rebinding) is refused then', async () => {
      const answers = ['127.0.0.1', '10.0.0.9'];
      let lookups = 0;
      const call = publicFetchWith({
        resolve: async () => [v4(answers[Math.min(lookups++, 1)]!)],
        // This machine stands in for the public internet.
        allowed: (address) => address === '127.0.0.1',
      });
      const first = await call(`http://api.example.com:${port}/`);
      expect(await first.text()).toBe('ok');
      // It connected to the address checked, keeping the name for Host.
      expect(hosts.at(-1)).toBe(`api.example.com:${port}`);
      await expect(call(`http://api.example.com:${port}/`)).rejects.toMatchObject({
        cause: { name: 'BlockedAddress' },
      });
      expect(lookups).toBe(2);
    });

    test("takes a Request with its method, headers and body, and answers with Node's own Response", async () => {
      const call = publicFetchWith({
        resolve: async () => [v4('127.0.0.1')],
        allowed: (address) => address === '127.0.0.1',
      });
      const response = await call(
        new Request(`http://api.example.com:${port}/`, {
          method: 'POST',
          headers: { 'x-call': 'one' },
          body: 'hello',
        }),
      );
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-answer')).toBe('yes');
      expect(await response.text()).toBe('ok');
      expect(bodies.at(-1)).toBe('POST one hello');
    });
  });
});

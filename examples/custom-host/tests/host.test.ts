/**
 * The example host starts with everything it adds and answers `/health` and
 * its own page, and its rate limit refuses the 121st call.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { nodeHandler } from '@embassys/runtime-node';
import { createEmbassy } from '@embassys/server';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, expect, test } from 'vite-plus/test';
import { hostOptions } from '../src/host.ts';

const SECRET = 'custom-host-test-secret-0123456789abcdefghij';
const nothing = async () => new Response(null, { status: 404 });
const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test('it starts with its connector and answers /health and its own page', async () => {
  const harness = await testStorage();
  cleanups.push(() => harness.close());
  const options = hostOptions();
  const server: Server = createServer(
    nodeHandler({
      start: () =>
        createEmbassy({
          ...options,
          secret: SECRET,
          // Set up from the start, as `EMBASSY_HEADLESS=1` would.
          settings: {
            publicUrl: 'http://localhost',
            oidc: { issuer: 'https://id.example', clientId: 'c', clientSecret: 's', label: 'Acme' },
          },
          storage: harness.storage,
          platform: { fetch: nothing, fetchClientMetadata: nothing },
        }),
    }),
  );
  cleanups.push(() => new Promise((done) => server.close(done)));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ status: 'ok' });
  expect(await (await fetch(`${base}/`)).text()).toContain('<h1>Acme</h1>');
  // Started with its connector and settings: signing in is the provider's.
  const signIn = (await (await fetch(`${base}/app/api/sign-in`)).json()) as Record<string, unknown>;
  expect(signIn).toMatchObject({ setup: false, password: false, oidc: { label: 'Acme' } });
});

test('the rate limit refuses a token past its calls, until the minute is over', () => {
  const throttle = hostOptions().security!.throttle!;
  const edge = { kind: 'edge', credential: 'token-hash-1' } as const;
  for (let call = 0; call < 120; call++) expect(throttle(edge)).toBeNull();
  expect(throttle(edge)).toBeGreaterThan(0);
  expect(throttle({ ...edge, credential: 'token-hash-2' })).toBeNull();
});

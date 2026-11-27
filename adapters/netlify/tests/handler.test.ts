/**
 * The Netlify function on PGlite with the real migrations: the client address
 * from Netlify's context, waiting after responses, and the whole flow Claude
 * and ChatGPT follow, ending in read_calendar.
 */
import { platformFetchClientMetadata } from '@embassys/auth';
import { createEmbassy } from '@embassys/server';
import { adapterSmoke } from '@embassys/server/testing';
import { postgresStorage, schema } from '@embassys/storage-postgres';
import { testDatabase } from '@embassys/storage-postgres/testing';
import { afterEach, expect, test } from 'vite-plus/test';
import { netlifyHandler } from '../src/handler.ts';

const SECRET = 'netlify-test-deploy-secret-0123456789abcdefghij';
const BASE = 'https://embassy-test.netlify.app';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test('the admin sets it up, then an assistant registers, gets a token and calls read_calendar', async () => {
  const { db, close } = await testDatabase();
  cleanups.push(close);
  const handler = netlifyHandler({
    start: () =>
      createEmbassy({
        secret: SECRET,
        storage: postgresStorage(db),
        platform: { fetchClientMetadata: platformFetchClientMetadata() },
        hooks: { routes: (app, ctx) => app.get('/ip', (c) => c.text(String(ctx.clientIp(c)))) },
      }),
  });
  const waited: Promise<unknown>[] = [];
  const context = {
    ip: '203.0.113.9',
    waitUntil: (promise: Promise<unknown>) => waited.push(promise),
  };
  const call = (input: string, init?: RequestInit) =>
    handler(new Request(input.startsWith('http') ? input : `${BASE}${input}`, init), context);

  await adapterSmoke({ base: BASE, secret: SECRET, fetch: call });
  expect(waited.length).toBeGreaterThan(0);
  await Promise.all(waited);
  // The deployment's own routes see the address Netlify reported; Embassy counts nothing by it (D134).
  expect(await (await call('/ip')).text()).toBe('203.0.113.9');
  const limits = await db.select({ key: schema.rateLimits.key }).from(schema.rateLimits);
  expect(limits.map((row) => row.key).join(' ')).not.toContain('203.0.113.9');
});

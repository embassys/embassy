/**
 * The Worker in workerd, on a local D1 with the real migrations: setup, discovery,
 * pages, and the whole flow Claude and ChatGPT follow, ending in read_calendar.
 */
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  waitOnExecutionContext,
  type D1Migration,
} from 'cloudflare:test';
import { adapterSmoke } from '@embassys/server/testing';
import { beforeAll, expect, test } from 'vite-plus/test';
import worker, { type Env } from '../src/index.ts';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

const BASE = 'http://localhost:8787';

/** Calls the Worker and waits for its after-response work, as the runtime would. */
async function call(input: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(input.startsWith('http') ? input : `${BASE}${input}`, init) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env as unknown as Env,
    ctx,
  );
  const body = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(body, response);
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const SECRET = 'worker-test-deploy-secret-0123456789abcdefghij';

test('before setup, only the setup page answers', async () => {
  expect((await call('/')).headers.get('location')).toBe('/app/setup');
  const page = await call('/app/setup');
  expect(page.status).toBe(200);
  expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect((await call('/mcp', { method: 'POST' })).status).toBe(503);
});

test('the admin sets it up, then an assistant registers, gets a token and calls read_calendar', async () => {
  await adapterSmoke({ base: BASE, secret: SECRET, fetch: call });
  const rows = await env.DB.prepare('select status from permissions').all<{ status: string }>();
  expect(rows.results).toEqual([{ status: 'pending' }]);
});

test('MCP asks for a token and points at its metadata', async () => {
  const response = await call('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain(
    `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
  );
});

test('protected resource metadata names the authorization server', async () => {
  const response = await call('/.well-known/oauth-protected-resource/mcp');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    resource: `${BASE}/mcp`,
    authorization_servers: [`${BASE}/api/auth`],
  });
});

test('the sign-in page is served with its security headers', async () => {
  const response = await call('/app/login');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
});

test('wrong passwords pause the account on D1, from whichever address they come', async () => {
  const signIn = (ip: string) =>
    call('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, 'cf-connecting-ip': ip },
      body: JSON.stringify({ email: 'owner@example.com', password: 'wrong-password' }),
    });
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) statuses.push((await signIn(`203.0.113.${i}`)).status);
  expect(statuses).toEqual(Array(10).fill(401));
  // Counted per account, never per address (D134).
  expect((await signIn('198.51.100.1')).status).toBe(429);
});

test('the Cron Trigger runs the scheduled job, which clears what expired', async () => {
  const nonces = env.DB.prepare('select nonce from used_nonces order by nonce');
  await env.DB.prepare(
    'insert into used_nonces (tenant, nonce, expires_at) values (?, ?, ?), (?, ?, ?)',
  )
    .bind('key-1', 'expired', Date.now() - 1000, 'key-1', 'live', Date.now() + 600_000)
    .run();
  const ctx = createExecutionContext();
  await worker.scheduled(
    { cron: '17 * * * *', scheduledTime: Date.now(), noRetry() {} },
    env as unknown as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect((await nonces.all()).results).toEqual([{ nonce: 'live' }]);
});

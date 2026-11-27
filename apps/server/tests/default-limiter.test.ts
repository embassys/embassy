/**
 * The default limiter (D136), on a real database: what it counts, by whom,
 * when a refusal ends, that 0 turns a limit off, that a refused key costs no
 * database until its window ends, and that new people asked are counted once.
 * Then on a server: used only without the deployment's own limiter, with the
 * numbers the admin sets.
 */
import { throttled, type LimitedCall } from '@embassys/core';
import type { Hono } from 'hono';
import { parseId, type RateLimitStore } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import { DEFAULT_LIMITS, defaultLimiter, type LimitSettings } from '../src/default-limiter.ts';
import { createEmbassy } from '../src/index.ts';
import { assistantToken, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const ADA = parseId('user', '0192d3a0-0000-7000-8000-000000000001')!;
const BOB = parseId('user', '0192d3a0-0000-7000-8000-000000000002')!;
const START = new Date('2026-10-24T12:00:30Z');

let harness: Awaited<ReturnType<typeof testStorage>>;
let clock: Date;
/** Statements the limiter sent: each `charge`, `count` and `hit`. */
let statements: string[];

function counted(store: RateLimitStore): RateLimitStore {
  return {
    hit: (...args) => (statements.push('hit'), store.hit(...args)),
    charge: (...args) => (statements.push('charge'), store.charge(...args)),
    count: (...args) => (statements.push('count'), store.count(...args)),
  };
}

function limiter(limits: Partial<LimitSettings> = {}) {
  return defaultLimiter({
    limits: { ...DEFAULT_LIMITS, ...limits },
    store: counted(harness.storage.system.rateLimits),
    hash: async (text) => `hash(${text})`,
    isSelf: async (userId, target) => userId === ADA && target === 'ada@example.com',
    now: () => clock,
  });
}

const tool = (userId = ADA, target: string | null = null): LimitedCall => ({
  kind: 'mcp.tool',
  tool: 'read_email',
  userId,
  clientId: 'client',
  target,
});

/** Asks `times` times; the answers. */
async function ask(
  shouldThrottle: ReturnType<typeof limiter>,
  call: LimitedCall,
  times = 1,
): Promise<(number | null)[]> {
  const answers: (number | null)[] = [];
  for (let i = 0; i < times; i++) answers.push(await shouldThrottle(call));
  return answers;
}

beforeAll(async () => {
  harness = await testStorage();
});
afterAll(() => harness.close());

describe('the default limiter', () => {
  beforeEach(async () => {
    await harness.reset();
    clock = START;
    statements = [];
  });

  test('refuses an account’s tool calls past the minute, until the minute is up', async () => {
    const shouldThrottle = limiter({ toolCallsPerMinute: 3 });
    expect(await ask(shouldThrottle, tool(), 3)).toEqual([null, null, null]);
    expect(await shouldThrottle(tool())).toBe(60);
    // Another account has its own.
    expect(await shouldThrottle(tool(BOB))).toBeNull();
    clock = new Date(START.getTime() + 45_000);
    expect(await shouldThrottle(tool())).toBe(15);
    clock = new Date(START.getTime() + 60_000);
    expect(await shouldThrottle(tool())).toBeNull();
  });

  test('a refused key costs no database until its window ends', async () => {
    const shouldThrottle = limiter({ toolCallsPerMinute: 1 });
    await ask(shouldThrottle, tool(), 2);
    statements = [];
    expect(await ask(shouldThrottle, tool(), 5)).toEqual([60, 60, 60, 60, 60]);
    expect(statements).toEqual([]);
    clock = new Date(START.getTime() + 60_000);
    expect(await shouldThrottle(tool())).toBeNull();
    expect(statements).toEqual(['charge']);
  });

  test('counts both of an account’s windows in one statement, and 0 turns one off', async () => {
    const shouldThrottle = limiter({ toolCallsPerMinute: 0, toolCallsPerHour: 2 });
    expect(await ask(shouldThrottle, tool(), 3)).toEqual([null, null, 3600]);
    expect(statements).toEqual(['charge', 'charge', 'charge']);
    const off = limiter({ toolCallsPerMinute: 0, toolCallsPerHour: 0 });
    statements = [];
    expect(await ask(off, tool(BOB), 3)).toEqual([null, null, null]);
    expect(statements).toEqual([]);
  });

  test('counts each new person asked once, never oneself, and never a refused ask', async () => {
    const shouldThrottle = limiter({ newPeoplePerDay: 2 });
    expect(await shouldThrottle(tool(ADA, 'kim@example.com'))).toBeNull();
    expect(await shouldThrottle(tool(ADA, ' KIM@example.com '))).toBeNull();
    expect(await shouldThrottle(tool(ADA, 'ada@example.com'))).toBeNull();
    expect(await shouldThrottle(tool(ADA, 'lee'))).toBeNull();
    // A third new person today is refused until the day's window ends.
    expect(await shouldThrottle(tool(ADA, 'max@example.com'))).toBe(86400);
    // Those asked before stay free, refused or not.
    expect(await shouldThrottle(tool(ADA, 'kim@example.com'))).toBeNull();
    expect(await shouldThrottle(tool(BOB, 'max@example.com'))).toBeNull();
    clock = new Date(START.getTime() + 86400_000);
    // Max was refused, so asking them now takes a slot of the new day.
    expect(await shouldThrottle(tool(ADA, 'max@example.com'))).toBeNull();
    expect(await shouldThrottle(tool(ADA, 'ann@example.com'))).toBeNull();
    expect(await shouldThrottle(tool(ADA, 'zed@example.com'))).not.toBeNull();
  });

  test('a week caps new people across days', async () => {
    const shouldThrottle = limiter({ newPeoplePerDay: 0, newPeoplePerWeek: 2 });
    expect(await shouldThrottle(tool(ADA, 'a'))).toBeNull();
    clock = new Date(START.getTime() + 2 * 86400_000);
    expect(await shouldThrottle(tool(ADA, 'b'))).toBeNull();
    expect(await shouldThrottle(tool(ADA, 'c'))).toBe(5 * 86400);
  });

  test('holds waits per account, and per server for everyone on another one', async () => {
    const shouldThrottle = limiter({ waitsPerMinute: 1, serverWaitsPerMinute: 2 });
    const wait = (userId: typeof ADA, server: string | null): LimitedCall => ({
      kind: 'wait',
      userId,
      clientId: 'client',
      server,
    });
    expect(await ask(shouldThrottle, wait(ADA, null), 2)).toEqual([null, 60]);
    expect(await shouldThrottle(wait(BOB, null))).toBeNull();
    // Two stand-ins from acme share acme's budget.
    expect(await shouldThrottle(wait(ADA, 'acme'))).toBeNull();
    expect(await shouldThrottle(wait(BOB, 'acme'))).toBeNull();
    expect(await shouldThrottle(wait(BOB, 'acme'))).toBe(60);
    expect(await shouldThrottle(wait(BOB, 'globex'))).toBeNull();
  });

  test('limits another server, and each person asking from it', async () => {
    const shouldThrottle = limiter({ serverCallsPerMinute: 4, serverPersonCallsPerMinute: 2 });
    const call = (server: string, handle: string): LimitedCall => ({
      kind: 'federation',
      server,
      handle,
      tool: 'read_email',
      target: 'ada',
    });
    expect(await ask(shouldThrottle, call('acme', 'bob'), 3)).toEqual([null, null, 60]);
    expect(await shouldThrottle(call('acme', 'eve'))).toBeNull();
    expect(await shouldThrottle(call('acme', 'max'))).toBe(60);
    expect(await shouldThrottle(call('globex', 'bob'))).toBeNull();
  });

  test('emails someone who never signed in a few times a day, whoever asks', async () => {
    const shouldThrottle = limiter({ guestEmailsPerDay: 1 });
    const email = (signedIn: boolean, aboutId: string): LimitedCall => ({
      kind: 'email',
      userId: BOB,
      signedIn,
      aboutId,
      server: null,
    });
    expect(await shouldThrottle(email(false, ADA))).toBeNull();
    expect(await shouldThrottle(email(false, 'someone-else'))).toBe(86400);
    expect(await shouldThrottle(email(true, ADA))).toBeNull();
  });

  test('limits the test POSTs to an account’s webhooks, and counts nothing else', async () => {
    const shouldThrottle = limiter({ webhookTestsPerHour: 1 });
    const webhook: LimitedCall = { kind: 'webhook', userId: ADA, clientId: 'client' };
    expect(await ask(shouldThrottle, webhook, 2)).toEqual([null, 3600]);
    statements = [];
    for (const call of [
      { kind: 'edge', credential: 'x' },
      { kind: 'auth', credential: null },
      { kind: 'v1', method: 'GET', route: '/v1/me', userId: ADA },
      { kind: 'mcp.events', method: 'events/list', userId: ADA, clientId: 'client' },
    ] satisfies LimitedCall[])
      expect(await shouldThrottle(call)).toBeNull();
    expect(statements).toEqual([]);
  });

  test('lets the call through when the database fails', async () => {
    const broken = defaultLimiter({
      limits: DEFAULT_LIMITS,
      store: {
        hit: () => Promise.reject(new Error('down')),
        charge: () => Promise.reject(new Error('down')),
        count: () => Promise.reject(new Error('down')),
      },
      hash: async (text) => text,
      isSelf: async () => false,
    });
    expect(await throttled(broken, tool())).toBeNull();
  });
});

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.url === CLIENT)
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

/** A server set up by its admin, with a member's assistant: the app, the admin and the token. */
async function server(throttle?: () => null) {
  const storage = await testStorage();
  const embassy = await createEmbassy({
    secret: SECRET,
    storage: storage.storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
    },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
    ...(throttle ? { security: { throttle } } : {}),
  });
  const app: Hono = embassy.app;
  const owner = new Browser(() => app);
  const member = new Browser(() => app);
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  const token = await assistantToken(() => app, member, CLIENT, CALLBACK);
  return { app, owner, token, close: () => storage.close() };
}

/** The defaults, as the admin page's form sends them. */
const given = Object.fromEntries(
  Object.entries(DEFAULT_LIMITS).map(([name, value]) => [name, String(value)]),
);

const limitsOf = async (owner: Browser) =>
  ((await (await owner.request('/v1/admin')).json()) as { limits: unknown }).limits;

describe('a server without a limiter of its own', () => {
  test('counts with the numbers the admin sets, 0 for none', async () => {
    const { app, owner, token, close } = await server();
    try {
      expect(await limitsOf(owner)).toEqual({
        values: DEFAULT_LIMITS,
        defaults: DEFAULT_LIMITS,
        ownLimiter: false,
      });
      const refused = await owner.json('/v1/admin/limits', {
        ...given,
        toolCallsPerMinute: '-1',
      });
      expect(refused.status).toBe(400);
      const saved = await owner.json('/v1/admin/limits', {
        ...given,
        toolCallsPerMinute: '2',
        newPeoplePerDay: '0',
      });
      expect(saved.status).toBe(200);
      expect(await limitsOf(owner)).toMatchObject({
        values: { toolCallsPerMinute: 2, newPeoplePerDay: 0, toolCallsPerHour: 10_000 },
      });
      for (let i = 0; i < 2; i++)
        expect(await toolCall(() => app, token, 'list_grants', {})).not.toMatchObject({
          error: 'rate_limited',
        });
      expect(await toolCall(() => app, token, 'list_grants', {})).toMatchObject({
        error: 'rate_limited',
        retry_after: expect.any(Number),
      });
    } finally {
      await close();
    }
  }, 30_000);

  test('leaves the counting to a deployment’s own limiter', async () => {
    const { app, owner, token, close } = await server(() => null);
    try {
      expect(await limitsOf(owner)).toMatchObject({ ownLimiter: true });
      await owner.json('/v1/admin/limits', {
        ...given,
        toolCallsPerMinute: '1',
      });
      for (let i = 0; i < 3; i++)
        expect(await toolCall(() => app, token, 'list_grants', {})).not.toMatchObject({
          error: 'rate_limited',
        });
    } finally {
      await close();
    }
  }, 30_000);
});

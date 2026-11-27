/**
 * First sign-in links (D72): a request emailed to someone with no sign-in of
 * their own yet signs them in to it, once; a hook can make such a link; an
 * account with a password gets the plain page.
 */
import { createAuth } from '@embassys/auth';
import type { LimitedCall } from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, type HookContext, type Embassy } from '../src/index.ts';
import {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';
import { totp } from './totp.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
let token: string;
let hookContext: HookContext | null = null;
const emails: { to: string[]; subject: string; text: string }[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  if (url.href === CLIENT)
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

const admin = new Browser(() => app);
/** What the limiter was asked about request emails, and how many each person without a sign-in got. */
const emailCalls: LimitedCall[] = [];
const unsignedEmails = new Map<string, number>();

/** The link to this server in the last email to `to`. */
function linkTo(to: string): string {
  const email = emails.findLast((e) => e.to.includes(to));
  const link = email?.text.split(/\s+/).find((word) => word.startsWith(`${BASE}/`));
  if (!link) throw new Error(`no link emailed to ${to}`);
  return link;
}

async function me(browser: Browser) {
  const response = await browser.request('/v1/me');
  return response.status === 200 ? ((await response.json()) as { email: string }) : null;
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, quickRetries: false },
    security: {
      // A deployment's cap on request emails to someone with no sign-in (D82).
      throttle: (call) => {
        if (call.kind !== 'email') return null;
        emailCalls.push(call);
        if (call.signedIn) return null;
        const sent = (unsignedEmails.get(call.userId) ?? 0) + 1;
        unsignedEmails.set(call.userId, sent);
        return sent > 5 ? 3600 : null;
      },
    },
    hooks: {
      onUnknownEmail: async ({ email }, ctx) => {
        hookContext = ctx;
        return ctx.people.add(email);
      },
    },
  });
  app = embassy.app;
  await setUp(admin);
  // Gmail set up, so a request for it waits for the person asked (D155).
  await admin.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  const mail = await admin.json('/v1/admin/mail', {
    apiKey: 're_test',
    from: 'Embassy <auth@example.com>',
  });
  expect(mail.status).toBe(200);
  token = await assistantToken(() => app, admin, CLIENT, CALLBACK);
});
afterAll(() => harness.close());

describe('first sign-in links', () => {
  let requestId: string;

  test('the request email to someone with no sign-in signs them in to the request', async () => {
    const asked = await toolCall(() => app, token, 'read_email', {
      target: 'guest@example.org',
      query_search: 'invoice',
    });
    expect(asked).toMatchObject({ status: 'waiting' });
    requestId = asked.request_id as string;
    await embassy.idle();
    const link = linkTo('guest@example.org');
    expect(link).toMatch(`${BASE}/api/auth/first-sign-in?token=`);

    const guest = new Browser(() => app);
    const opened = await guest.request(link);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe(`/app/requests/${requestId}`);
    expect(await me(guest)).toMatchObject({ email: 'guest@example.org' });
  });

  test('a link works once', async () => {
    const again = await new Browser(() => app).request(linkTo('guest@example.org'));
    expect(again.status).toBe(302);
    expect(again.headers.get('location')).toBe('/app/login?error=INVALID_TOKEN');
  });

  test('a made-up token signs nobody in', async () => {
    const browser = new Browser(() => app);
    const opened = await browser.request('/api/auth/first-sign-in?token=not-a-real-token');
    expect(opened.headers.get('location')).toBe('/app/login?error=INVALID_TOKEN');
    expect(await me(browser)).toBeNull();
  });

  test('a hook can make one, for a page of the app only', async () => {
    const ctx = hookContext!;
    const person = await ctx.people.add('guest@example.org');
    const link = await ctx.people.signInLink(person, { returnTo: 'https://evil.example/' });
    const browser = new Browser(() => app);
    const opened = await browser.request(link!);
    expect(opened.headers.get('location')).toBe('/app');
    expect(await me(browser)).toMatchObject({ email: 'guest@example.org' });
  });

  test('a guest who turns on two-step sign-in gets none (D192)', async () => {
    const ctx = hookContext!;
    const person = await ctx.people.add('stepper@example.org');
    const browser = new Browser(() => app);
    await browser.request((await ctx.people.signInLink(person))!);
    expect(await me(browser)).toMatchObject({ email: 'stepper@example.org' });
    // No password to give: a recent sign-in is enough.
    const enabled = await browser.json('/api/auth/two-factor/enable', {});
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const uri = ((await enabled.json()) as { totpURI: string }).totpURI;
    const verified = await browser.json('/api/auth/two-factor/verify-totp', {
      code: await totp(uri),
    });
    expect(verified.status).toBe(200);
    expect(await ctx.people.signInLink(person)).toBeNull();
  });

  test('someone with a password gets none, and their email links to the page', async () => {
    const ctx = hookContext!;
    const owner = await ctx.people.add(ADMIN.email);
    expect(await ctx.people.signInLink(owner)).toBeNull();
  });
});

describe('people the hook did not add', () => {
  /** What code that brings people over uses: Embassy's auth on the same database. */
  const auth = () =>
    createAuth({
      publicUrl: BASE,
      secret: SECRET,
      storage: harness.storage,
      fetchClientMetadata: outbound,
    });

  /** Asks `to` for their email, and returns the link the request email carried. */
  async function emailedLink(to: string, query: string) {
    const asked = await toolCall(() => app, token, 'read_email', {
      target: to,
      query_search: query,
    });
    expect(asked).toMatchObject({ status: 'waiting' });
    await embassy.idle();
    return { link: linkTo(to), requestId: asked.request_id as string };
  }

  test('someone brought over from elsewhere, not signed in here yet, gets the page', async () => {
    // As Embassys' import makes an Envoy account whose sign-in is at another issuer.
    await auth().accounts.create({ email: 'carried@example.com', name: 'Carried', role: 'member' });
    const { link, requestId } = await emailedLink('carried@example.com', 'carried');
    expect(link).toBe(`${BASE}/app/requests/${requestId}`);
    // They signed up elsewhere: not capped as someone who never did.
    expect(emailCalls.at(-1)).toMatchObject({ kind: 'email', signedIn: true });
    const person = await hookContext!.people.add('carried@example.com');
    expect(await hookContext!.people.signInLink(person)).toBeNull();
  });

  test('someone whose provider sign-in was forgotten gets the page', async () => {
    // As when the provider's client changes (D62): every link to it is forgotten.
    const moved = await auth().accounts.create({
      email: 'moved@example.com',
      name: 'Moved',
      role: 'member',
    });
    expect(await auth().accounts.linkOidcSignIn(moved.id, 'moved-sub')).toBe('linked');
    await auth().accounts.forgetOidcSignIns();
    const { link, requestId } = await emailedLink('moved@example.com', 'moved');
    expect(link).toBe(`${BASE}/app/requests/${requestId}`);
    expect(emailCalls.at(-1)).toMatchObject({ kind: 'email', signedIn: true });
  });
});

describe('the limiter on request emails (D82)', () => {
  /** A member's assistant, signed in as the member. */
  async function memberAssistant(email: string) {
    const link = await linkOf(await admin.json('/v1/admin/invites', { email, role: 'member' }));
    const member = new Browser(() => app);
    const accepted = await member.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: email.split('@')[0],
      password: 'member-password-1',
    });
    expect(accepted.status).toBe(200);
    expect((await member.signIn(email, 'member-password-1')).status).toBe(200);
    return assistantToken(() => app, member, CLIENT, CALLBACK);
  }

  test('is asked before each one, and holds back what it refuses', async () => {
    const tokens = [
      token,
      await memberAssistant('ann@example.com'),
      await memberAssistant('bob@example.com'),
    ];
    const to = 'many@example.org';
    const before = emails.filter((e) => e.to.includes(to)).length;
    let waiting = 0;
    // Three each: within the three an hour about one person, nine in all.
    for (const [i, caller] of tokens.entries())
      for (const query of ['a', 'b', 'c']) {
        const asked = await toolCall(() => app, caller, 'read_email', {
          target: to,
          query_search: `${query}${i}`,
        });
        if (asked.status === 'waiting') waiting++;
        await embassy.idle();
      }
    expect(waiting).toBe(9);
    // The limiter's five a day for someone with no sign-in, whoever asks.
    expect(emails.filter((e) => e.to.includes(to)).length - before).toBe(5);
    expect(emailCalls.at(-1)).toEqual({
      kind: 'email',
      userId: expect.any(String),
      signedIn: false,
      aboutId: expect.any(String),
      server: null,
    });
  });
});

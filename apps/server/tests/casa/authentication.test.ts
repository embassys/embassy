/**
 * Google CASA AL1, section 1 (authentication), as the product passed it on
 * 2026-11-15: wrong passwords, codes and authenticator codes are limited per
 * account or address, passwords are 10 to 128 characters and checked against
 * breaches, emailed codes are eight letters and digits that last 10 minutes
 * and work once (D226), first sign-in links, invites and reset links last a
 * day (D225), every one-time value is long and random, and each works once.
 * See docs/casa.md. The clock is faked (the date only) where a lifetime is
 * checked, and given back after each test.
 */
import {
  EMAIL_CODE_ALPHABET,
  EMAIL_CODE_LENGTH,
  EMAIL_CODE_SECONDS,
  FIRST_SIGN_IN_SECONDS,
  MIN_PASSWORD_LENGTH,
  PWNED_RANGE_URL,
  RESET_LINK_SECONDS,
  breachedPasswordCheck,
  emailCode,
} from '@embassys/auth';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { LIMITS } from '../../src/limits.ts';
import { EXCHANGE_SECONDS } from '../../src/mobile-auth.ts';
import { createEmbassy, type Embassy } from '../../src/index.ts';
import { assistantToken, BASE, Browser, linkOf, SECRET, setUp, toolCall } from '../helpers.ts';
import { totp } from '../totp.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** A password the breach corpus (stubbed below) has seen. */
const BREACHED = 'password1234';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
let assistant: string;
const emails: { to: string[]; subject: string; text: string }[] = [];
/** What the server sent the breach API: the paths it asked for. */
const pwnedAsked: string[] = [];

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

/**
 * Node's scrypt, to check the stored hash: the server's package has no Node
 * types, so it is imported by a name the compiler does not resolve.
 */
const NODE_CRYPTO = 'node:crypto';
const { scryptSync } = (await import(NODE_CRYPTO)) as {
  scryptSync: (password: string, salt: string, length: number, options: object) => Uint8Array;
};
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Resend, the breach API (which knows `BREACHED`) and the assistant's metadata. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  if (url.href.startsWith(PWNED_RANGE_URL)) {
    pwnedAsked.push(url.pathname);
    const breached = await sha1Hex(BREACHED);
    const lines = ['0000000000000000000000000000000000A:0'];
    if (url.pathname.endsWith(`/${breached.slice(0, 5)}`)) lines.push(`${breached.slice(5)}:42`);
    return new Response(lines.join('\r\n'));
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

function post(browser: Browser, path: string, body: object) {
  return browser.json(`/api/auth${path}`, body);
}

async function signedInAs(browser: Browser): Promise<string | null> {
  const me = await browser.request('/v1/me');
  return me.status === 200 ? ((await me.json()) as { email: string }).email : null;
}

/** An invite link's token, for `email`. */
async function inviteToken(email: string): Promise<string> {
  const link = await linkOf(await admin.json('/v1/admin/invites', { email, role: 'member' }));
  return link.split('/').at(-1)!;
}

/** A new member with a password, for a test of their own: `<name>@example.com`. */
async function member(name: string) {
  const person = { email: `${name}@example.com`, password: `${name}-password-1` };
  const accepted = await new Browser(() => app).json('/v1/invites/accept', {
    token: await inviteToken(person.email),
    name,
    password: person.password,
  });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  return person;
}

/** The code in the last email to `to`. */
function codeTo(to: string): string {
  const email = emails.findLast((e) => e.to.includes(to));
  const code = email?.text.match(/^([2-9A-HJKMNP-Z]{8})$/m)?.[1];
  if (!code) throw new Error(`no code emailed to ${to}`);
  return code;
}
const sentTo = (to: string) => emails.filter((e) => e.to.includes(to)).length;
/** A wrong code for `code`, of the right shape. */
const wrongFor = (code: string) => (code === '2222AAAA' ? '3333BBBB' : '2222AAAA');

async function askCode(email: string, type: 'sign-in' | 'forget-password' = 'sign-in') {
  const browser = new Browser(() => app);
  const response =
    type === 'sign-in'
      ? await post(browser, '/email-otp/send-verification-otp', { email, type })
      : await post(browser, '/email-otp/request-password-reset', { email });
  expect(response.status).toBe(200);
  return browser;
}

/** The verification rows Better Auth keeps that name `text`. */
async function verificationsNaming(text: string) {
  return (await harness.db.select().from(schema.verification)).filter((row) =>
    row.identifier.includes(text),
  );
}

/** The link to this server in the last email to `to`. */
function linkTo(to: string): string {
  const email = emails.findLast((e) => e.to.includes(to));
  const link = email?.text.split(/\s+/).find((word) => word.startsWith(`${BASE}/`));
  if (!link) throw new Error(`no link emailed to ${to}`);
  return link;
}

/** Has an assistant ask `guest` (no account yet), which emails them a first sign-in link. */
async function firstSignInLinkFor(guest: string): Promise<string> {
  const asked = await toolCall(() => app, assistant, 'read_email', {
    target: guest,
    query_search: 'invoice',
  });
  expect(asked).toMatchObject({ status: 'waiting' });
  await embassy.idle();
  return linkTo(guest);
}

/** Turns two-step sign-in on for `person`: the authenticator's address and the backup codes. */
async function withAuthenticator(person: { email: string; password: string }) {
  const browser = new Browser(() => app);
  expect((await browser.signIn(person.email, person.password)).status).toBe(200);
  const enabled = await post(browser, '/two-factor/enable', { password: person.password });
  expect(enabled.status, await enabled.clone().text()).toBe(200);
  const body = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
  expect(
    (await post(browser, '/two-factor/verify-totp', { code: await totp(body.totpURI) })).status,
  ).toBe(200);
  return { uri: body.totpURI, backupCodes: body.backupCodes };
}

/** A password sign-in that stops at the second step: the browser holding the challenge. */
async function challenge(person: { email: string; password: string }): Promise<Browser> {
  const browser = new Browser(() => app);
  const response = await browser.signIn(person.email, person.password);
  expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
  return browser;
}

/** A wrong authenticator code. */
const wrongTotp = async (uri: string) => ((await totp(uri)) === '000000' ? '111111' : '000000');

/**
 * A phone's sign-in up to the hand-off (`/auth/mobile/*`, as `phoneSession`
 * does): the one-time code the browser hands the app, and the app's verifier.
 */
async function phoneHandOff(person: { email: string; password: string }) {
  const verifier = randomToken(48);
  const started = (await (
    await app.request(`${BASE}/auth/mobile/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: await codeChallenge(verifier), state: randomToken() }),
    })
  ).json()) as { authorization_url: string };
  const browser = new Browser(() => app);
  expect((await browser.request(started.authorization_url)).status).toBe(302);
  expect((await browser.signIn(person.email, person.password)).status).toBe(200);
  const back = (await browser.request('/app/mobile/return')).headers.get('location')!;
  const code = new URLSearchParams(back.split('?')[1]).get('code')!;
  return { code, verifier };
}

const exchange = (handOff: { code: string; verifier: string }) =>
  app.request(`${BASE}/auth/mobile/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(handOff),
  });

/** Fakes the date from now on (timers run as usual); `afterEach` gives the real one back. */
function fakeClock() {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  return (ms: number) => vi.setSystemTime(start + ms);
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, quickRetries: false },
    security: {
      // Lets everything through: only Embassy's own limits count here.
      throttle: () => null,
      // The production check, against the stubbed breach API.
      checkPassword: breachedPasswordCheck(outbound),
    },
    hooks: { onUnknownEmail: async ({ email }, ctx) => ctx.people.add(email) },
  });
  app = embassy.app;
  await setUp(admin);
  // Gmail set up, so a request for it waits for the guest asked and emails them.
  await admin.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(
    (await admin.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <a@example.com>' }))
      .status,
  ).toBe(200);
  expect((await admin.json('/v1/admin/email-codes/on', {})).status).toBe(200);
  assistant = await assistantToken(() => app, admin, CLIENT, CALLBACK);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => harness.close());

describe('CASA 1.1.1 brute force', () => {
  test('ten wrong passwords for one account pause it for 15 minutes with 429', async () => {
    expect(LIMITS.password, 'CASA 1.1.1: password limit').toEqual({
      max: 10,
      windowSeconds: 15 * 60,
    });
    const person = await member('avery');
    const at = fakeClock();
    for (let i = 1; i <= 10; i++)
      expect(
        (await new Browser(() => app).signIn(person.email, 'not-the-password')).status,
        `CASA 1.1.1: wrong password ${i}`,
      ).toBe(401);
    expect(
      (await new Browser(() => app).signIn(person.email, person.password)).status,
      'CASA 1.1.1: the right password after 10 wrong',
    ).toBe(429);
    at(15 * MINUTE + SECOND);
    expect(
      (await new Browser(() => app).signIn(person.email, person.password)).status,
      'CASA 1.1.1: the right password once the 15 minutes are over',
    ).toBe(200);
  });

  test('five wrong current passwords pause changing it with 429', async () => {
    expect(LIMITS['change-password'], 'CASA 1.1.1: change-password limit').toEqual({
      max: 5,
      windowSeconds: 15 * 60,
    });
    const person = await member('blake');
    const browser = new Browser(() => app);
    expect((await browser.signIn(person.email, person.password)).status).toBe(200);
    const change = (currentPassword: string) =>
      post(browser, '/change-password', {
        currentPassword,
        newPassword: 'blake-password-2',
        revokeOtherSessions: true,
      });
    for (let i = 1; i <= 5; i++)
      expect((await change('not-the-password')).status, `CASA 1.1.1: wrong current ${i}`).toBe(400);
    expect((await change(person.password)).status, 'CASA 1.1.1: after 5 wrong').toBe(429);
  });

  test('an emailed code takes three tries', async () => {
    const person = await member('casey');
    const browser = await askCode(person.email);
    const code = codeTo(person.email);
    for (let i = 1; i <= 3; i++)
      expect(
        (await post(browser, '/sign-in/email-otp', { email: person.email, otp: wrongFor(code) }))
          .status,
        `CASA 1.1.1: wrong code ${i}`,
      ).toBe(400);
    expect(
      (await post(browser, '/sign-in/email-otp', { email: person.email, otp: code })).status,
      'CASA 1.1.1: the right code after 3 wrong',
    ).toBe(403);
    expect(await signedInAs(browser)).toBeNull();
  });

  test('ten wrong codes for one address in an hour answer 429', async () => {
    expect(LIMITS['email-code'], 'CASA 1.1.1: wrong-code limit').toEqual({
      max: 10,
      windowSeconds: 60 * 60,
    });
    const person = await member('devon');
    const browser = await askCode(person.email);
    const wrong = wrongFor(codeTo(person.email));
    // The code itself is spent after three (403, then 400 once it is gone); the address is not yet.
    for (let i = 1; i <= 10; i++)
      expect([400, 403], `CASA 1.1.1: wrong code ${i}`).toContain(
        (await post(browser, '/sign-in/email-otp', { email: person.email, otp: wrong })).status,
      );
    expect(
      (await post(browser, '/sign-in/email-otp', { email: person.email, otp: wrong })).status,
      'CASA 1.1.1: the 11th wrong code',
    ).toBe(429);
  });

  test('at most five codes are emailed to one address in 15 minutes', async () => {
    expect(LIMITS['sign-in-code'], 'CASA 1.1.1: codes-sent limit').toEqual({
      max: 5,
      windowSeconds: 15 * 60,
    });
    const person = await member('emery');
    const before = sentTo(person.email);
    for (let i = 0; i < 7; i++) await askCode(person.email);
    expect(sentTo(person.email) - before, 'CASA 1.1.1: codes sent of 7 asked').toBe(5);
  });

  test('a password is 10 to 128 characters', async () => {
    expect(MIN_PASSWORD_LENGTH, 'CASA 1.1.1: shortest password').toBe(10);
    const accept = (token: string, password: string) =>
      new Browser(() => app).json('/v1/invites/accept', { token, name: 'Finley', password });
    const token = await inviteToken('finley@example.com');
    expect((await accept(token, 'a'.repeat(9))).status, 'CASA 1.1.1: 9').toBe(400);
    expect((await accept(token, 'b'.repeat(129))).status, 'CASA 1.1.1: 129').toBe(400);
    expect((await accept(token, 'c'.repeat(128))).status, 'CASA 1.1.1: 128').toBe(200);
    const other = await inviteToken('gray@example.com');
    expect((await accept(other, 'gray-pass1')).status, 'CASA 1.1.1: 10').toBe(200);

    // Changing it holds to the same lengths.
    const browser = new Browser(() => app);
    expect((await browser.signIn('gray@example.com', 'gray-pass1')).status).toBe(200);
    for (const [newPassword, status] of [
      ['gray-pass', 400],
      ['d'.repeat(129), 400],
      ['gray-pass2', 200],
    ] as const)
      expect(
        (
          await post(browser, '/change-password', {
            currentPassword: 'gray-pass1',
            newPassword,
          })
        ).status,
        `CASA 1.1.1: changing to ${newPassword.length} characters`,
      ).toBe(status);
  });

  test('a password found in breaches is refused, and only five characters of its hash leave', async () => {
    const browser = new Browser(() => app);
    const refused = await browser.json('/v1/invites/accept', {
      token: await inviteToken('harper@example.com'),
      name: 'Harper',
      password: BREACHED,
    });
    expect(refused.status, 'CASA 1.1.1: breached password at an invite').toBe(400);
    expect(JSON.stringify(await refused.json())).toContain('known data breaches');
    const person = await member('indigo');
    const signedIn = new Browser(() => app);
    expect((await signedIn.signIn(person.email, person.password)).status).toBe(200);
    const changed = await post(signedIn, '/change-password', {
      currentPassword: person.password,
      newPassword: BREACHED,
    });
    expect(changed.status, 'CASA 1.1.1: breached password on a change').toBe(400);
    expect(((await changed.json()) as { code: string }).code).toBe('PASSWORD_COMPROMISED');
    const hash = await sha1Hex(BREACHED);
    expect(pwnedAsked.length).toBeGreaterThan(0);
    for (const path of pwnedAsked)
      expect(path, 'CASA 1.1.1: k-anonymity').toMatch(/\/[0-9A-F]{5}$/);
    expect(pwnedAsked.join()).not.toContain(hash.slice(5));
  });

  test('an authenticator code takes five tries per sign-in', async () => {
    const person = await member('jordan');
    const { uri } = await withAuthenticator(person);
    const browser = await challenge(person);
    for (let i = 1; i <= 5; i++)
      expect(
        (await post(browser, '/two-factor/verify-totp', { code: await wrongTotp(uri) })).status,
        `CASA 1.1.1: wrong authenticator code ${i}`,
      ).toBe(401);
    const sixth = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(sixth.status, 'CASA 1.1.1: the right code after 5 wrong').toBe(400);
    expect(await signedInAs(browser)).toBeNull();
  });

  test('ten failed authenticator codes lock the account for 15 minutes', async () => {
    const person = await member('kendall');
    const { uri } = await withAuthenticator(person);
    const at = fakeClock();
    for (let round = 0; round < 2; round++) {
      const browser = await challenge(person);
      for (let i = 0; i < 5; i++)
        await post(browser, '/two-factor/verify-totp', { code: await wrongTotp(uri) });
    }
    const locked = await challenge(person);
    expect(
      (await post(locked, '/two-factor/verify-totp', { code: await totp(uri) })).status,
      'CASA 1.1.1: the right code after 10 failures',
    ).toBe(429);
    at(14 * MINUTE);
    const still = await challenge(person);
    expect(
      (await post(still, '/two-factor/verify-totp', { code: await totp(uri) })).status,
      'CASA 1.1.1: still locked at 14 minutes',
    ).toBe(429);
    at(15 * MINUTE + SECOND);
    const after = await challenge(person);
    expect(
      (await post(after, '/two-factor/verify-totp', { code: await totp(uri) })).status,
      'CASA 1.1.1: unlocked after 15 minutes',
    ).toBe(200);
  });
});

describe('CASA 1.1.2 initial codes random and short-lived', () => {
  test('an emailed code is eight of 23456789ABCDEFGHJKMNPQRSTUVWXYZ, with a letter and a digit (D226)', async () => {
    expect(EMAIL_CODE_ALPHABET, 'CASA 1.1.2: alphabet').toBe('23456789ABCDEFGHJKMNPQRSTUVWXYZ');
    expect(EMAIL_CODE_LENGTH, 'CASA 1.1.2: length').toBe(8);
    const person = await member('lane');
    await askCode(person.email);
    const sent = [codeTo(person.email), ...Array.from({ length: 500 }, () => emailCode())];
    for (const code of sent) {
      expect(code, 'CASA 1.1.2: code shape').toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
      expect(code, 'CASA 1.1.2: a letter').toMatch(/[A-Z]/);
      expect(code, 'CASA 1.1.2: a digit').toMatch(/[0-9]/);
    }
  });

  test('an emailed code works for 10 minutes', async () => {
    expect(EMAIL_CODE_SECONDS, 'CASA 1.1.2: code lifetime').toBe(600);
    const person = await member('morgan');
    const at = fakeClock();
    const late = await askCode(person.email);
    at(10 * MINUTE + SECOND);
    expect(
      (await post(late, '/sign-in/email-otp', { email: person.email, otp: codeTo(person.email) }))
        .status,
      'CASA 1.1.2: a code after 10 minutes',
    ).toBe(400);
    const inTime = await askCode(person.email);
    at(10 * MINUTE + SECOND + 9 * MINUTE + 50 * SECOND);
    expect(
      (
        await post(inTime, '/sign-in/email-otp', {
          email: person.email,
          otp: codeTo(person.email),
        })
      ).status,
      'CASA 1.1.2: a code within 10 minutes',
    ).toBe(200);
  });

  test('an emailed code works once', async () => {
    const person = await member('noel');
    const browser = await askCode(person.email);
    const code = codeTo(person.email);
    expect(
      (await post(browser, '/sign-in/email-otp', { email: person.email, otp: code })).status,
    ).toBe(200);
    expect(
      (await post(new Browser(() => app), '/sign-in/email-otp', { email: person.email, otp: code }))
        .status,
      'CASA 1.1.2: a used code',
    ).toBe(400);
  });

  test('an emailed code is stored only as a hash', async () => {
    const person = await member('oakley');
    await askCode(person.email);
    const code = codeTo(person.email);
    const rows = await verificationsNaming(person.email);
    expect(rows.length, 'CASA 1.1.2: a stored code').toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.value, 'CASA 1.1.2: stored code').not.toContain(code);
      expect(row.identifier).not.toContain(code);
    }
  });

  test('a first sign-in link is 256 random bits, kept as its SHA-256, and works once', async () => {
    const link = await firstSignInLinkFor('parker.guest@example.com');
    const token = new URL(link).searchParams.get('token')!;
    expect(token, 'CASA 1.1.2: 32 random bytes, base64url').toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = (await harness.db.select().from(schema.verification)).filter((row) =>
      row.identifier.startsWith('first-sign-in:'),
    );
    expect(
      rows.map((row) => row.identifier),
      'CASA 1.1.2: stored as SHA-256',
    ).toContain(`first-sign-in:${await sha256Hex(token)}`);
    expect(JSON.stringify(rows)).not.toContain(token);
    const guest = new Browser(() => app);
    expect((await guest.request(link)).status).toBe(302);
    expect(await signedInAs(guest)).toBe('parker.guest@example.com');
    const again = await new Browser(() => app).request(link);
    expect(again.headers.get('location'), 'CASA 1.1.2: a used link').toBe(
      '/app/login?error=INVALID_TOKEN',
    );
  });

  test('a first sign-in link lasts 24 hours (D225)', async () => {
    expect(FIRST_SIGN_IN_SECONDS, 'CASA 1.1.2: first sign-in link lifetime').toBe(24 * 60 * 60);
    const at = fakeClock();
    const link = await firstSignInLinkFor('quinn.guest@example.com');
    const token = new URL(link).searchParams.get('token')!;
    const identifier = `first-sign-in:${await sha256Hex(token)}`;
    const row = (await harness.db.select().from(schema.verification)).find(
      (one) => one.identifier === identifier,
    )!;
    expect(row.expiresAt.getTime() - Date.now(), 'CASA 1.1.2: stored lifetime').toBe(24 * HOUR);
    at(24 * HOUR + MINUTE);
    const guest = new Browser(() => app);
    const late = await guest.request(`/api/auth/first-sign-in?token=${token}`);
    expect(late.headers.get('location'), 'CASA 1.1.2: a link after 24 hours').toBe(
      '/app/login?error=INVALID_TOKEN',
    );
    expect(await signedInAs(guest)).toBeNull();
  });

  test('an invite link lasts 24 hours (D225)', async () => {
    const at = fakeClock();
    const inTime = await inviteToken('reese@example.com');
    const late = await inviteToken('sage@example.com');
    const accept = (token: string, name: string) =>
      new Browser(() => app).json('/v1/invites/accept', {
        token,
        name,
        password: `${name}-password-1`,
      });
    at(23 * HOUR + 59 * MINUTE);
    expect((await accept(inTime, 'reese')).status, 'CASA 1.1.2: invite before 24 hours').toBe(200);
    at(24 * HOUR + MINUTE);
    expect((await accept(late, 'sage')).status, 'CASA 1.1.2: invite after 24 hours').toBe(410);
  });

  test('an admin’s reset link lasts 24 hours', async () => {
    expect(RESET_LINK_SECONDS, 'CASA 1.1.2: reset link lifetime').toBe(24 * 60 * 60);
    const people = [await member('tatum'), await member('tobin')];
    const at = fakeClock();
    const [inTime, late] = await Promise.all(
      people.map(async (person) => {
        const id = (await harness.storage.accounts.byEmail(person.email))!.id;
        const link = await linkOf(await admin.json(`/v1/admin/people/${id}/reset-link`, {}));
        return link.match(/\/reset-password\/([^?]+)/)![1]!;
      }),
    );
    const reset = async (token: string) =>
      (
        await new Browser(() => app).json('/api/auth/reset-password', {
          token,
          newPassword: 'reset-password-2',
        })
      ).status;
    at(23 * HOUR + 59 * MINUTE);
    expect(await reset(inTime!), 'CASA 1.1.2: a reset link before 24 hours').toBe(200);
    at(24 * HOUR + MINUTE);
    expect(await reset(late!), 'CASA 1.1.2: a reset link after 24 hours').toBe(400);
  });
});

describe('CASA 1.1.3 password storage', () => {
  test('a password is kept as scrypt with a salt of its own, never as itself', async () => {
    const one = await member('umber');
    const two = await member('vale');
    // The same password for both, so only the salt tells them apart.
    for (const person of [one, two]) {
      const browser = new Browser(() => app);
      expect((await browser.signIn(person.email, person.password)).status).toBe(200);
      expect(
        (
          await post(browser, '/change-password', {
            currentPassword: person.password,
            newPassword: 'shared-password-1',
          })
        ).status,
      ).toBe(200);
    }
    const rows = await harness.db.select().from(schema.account);
    const stored = await Promise.all(
      [one, two].map(async (person) => {
        const id = (await harness.storage.accounts.byEmail(person.email))!.id;
        return rows.find((row) => row.userId === id && row.providerId === 'credential')!.password!;
      }),
    );
    for (const hash of stored) {
      expect(hash, 'CASA 1.1.3: a 16-byte salt and a 64-byte key').toMatch(
        /^[0-9a-f]{32}:[0-9a-f]{128}$/,
      );
      expect(hash).not.toContain('shared-password-1');
      const [salt, key] = hash.split(':') as [string, string];
      // scrypt, N = 16384, r = 16, p = 1, as Better Auth hashes it.
      const derived = scryptSync('shared-password-1', salt, 64, {
        N: 16384,
        r: 16,
        p: 1,
        maxmem: 128 * 16384 * 16 * 2,
      });
      expect(hex(derived), 'CASA 1.1.3: scrypt').toBe(key);
    }
    expect(stored[0], 'CASA 1.1.3: per-password salt').not.toBe(stored[1]);
  });
});

describe('CASA 1.3.1 out-of-band verifier expiry', () => {
  test('codes last 10 minutes and first sign-in links 24 hours', () => {
    expect(EMAIL_CODE_SECONDS, 'CASA 1.3.1: code lifetime').toBe(10 * 60);
    expect(FIRST_SIGN_IN_SECONDS, 'CASA 1.3.1: first sign-in link lifetime').toBe(24 * 60 * 60);
  });

  test('a password reset code lasts 10 minutes', async () => {
    const person = await member('wren');
    const at = fakeClock();
    const browser = await askCode(person.email, 'forget-password');
    at(10 * MINUTE + SECOND);
    expect(
      (
        await post(browser, '/email-otp/reset-password', {
          email: person.email,
          otp: codeTo(person.email),
          password: 'wren-password-2',
        })
      ).status,
      'CASA 1.3.1: a reset code after 10 minutes',
    ).toBe(400);
  });

  test('a phone’s hand-off code lasts 60 seconds', async () => {
    expect(EXCHANGE_SECONDS, 'CASA 1.3.1: hand-off lifetime').toBe(60);
    const person = await member('xander');
    const at = fakeClock();
    const late = await phoneHandOff(person);
    const inTime = await phoneHandOff(person);
    at(50 * SECOND);
    expect((await exchange(inTime)).status, 'CASA 1.3.1: hand-off within 60 s').toBe(200);
    at(61 * SECOND);
    expect((await exchange(late)).status, 'CASA 1.3.1: hand-off after 60 s').toBe(401);
  });

  test('a pending second step lasts 10 minutes', async () => {
    const person = await member('yael');
    const { uri } = await withAuthenticator(person);
    const at = fakeClock();
    const browser = await challenge(person);
    at(10 * MINUTE + SECOND);
    const late = await post(browser, '/two-factor/verify-totp', { code: await totp(uri) });
    expect(late.status, 'CASA 1.3.1: second step after 10 minutes').toBeGreaterThanOrEqual(400);
    expect(await signedInAs(browser)).toBeNull();
    const fresh = await challenge(person);
    at(10 * MINUTE + SECOND + 9 * MINUTE);
    expect(
      (await post(fresh, '/two-factor/verify-totp', { code: await totp(uri) })).status,
      'CASA 1.3.1: second step within 10 minutes',
    ).toBe(200);
  });
});

describe('CASA 1.3.2 out-of-band verifier single use', () => {
  test('a code is deleted once used, and after three wrong tries', async () => {
    const used = await member('zion');
    const browser = await askCode(used.email);
    expect(
      (await post(browser, '/sign-in/email-otp', { email: used.email, otp: codeTo(used.email) }))
        .status,
    ).toBe(200);
    expect(await verificationsNaming(used.email), 'CASA 1.3.2: used code').toEqual([]);

    const tried = await member('ari');
    const guessing = await askCode(tried.email);
    const code = codeTo(tried.email);
    for (let i = 0; i < 3; i++)
      await post(guessing, '/sign-in/email-otp', { email: tried.email, otp: wrongFor(code) });
    expect(
      (await post(guessing, '/sign-in/email-otp', { email: tried.email, otp: code })).status,
    ).toBe(403);
    expect(await verificationsNaming(tried.email), 'CASA 1.3.2: code after 3 tries').toEqual([]);
  });

  test('a first sign-in link works once', async () => {
    const link = await firstSignInLinkFor('bowie.guest@example.com');
    expect((await new Browser(() => app).request(link)).headers.get('location')).not.toContain(
      'INVALID_TOKEN',
    );
    expect(
      (await new Browser(() => app).request(link)).headers.get('location'),
      'CASA 1.3.2: a first sign-in link opened again',
    ).toBe('/app/login?error=INVALID_TOKEN');
  });

  test('a phone’s hand-off code works once', async () => {
    const handOff = await phoneHandOff(await member('cruz'));
    expect((await exchange(handOff)).status).toBe(200);
    expect((await exchange(handOff)).status, 'CASA 1.3.2: hand-off traded again').toBe(401);
  });

  test('a connection’s OAuth state works once', async () => {
    const person = await member('dale');
    const browser = new Browser(() => app);
    expect((await browser.signIn(person.email, person.password)).status).toBe(200);
    const started = await browser.request('/v1/connections/google/start', { method: 'POST' });
    expect(started.status).toBe(303);
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const back = async (query: string) => {
      const response = await browser.request(`/v1/connections/google/callback?${query}`);
      return `${response.headers.get('location') ?? ''} ${await response.text()}`;
    };
    // Cancelled at Google: the attempt is spent all the same.
    expect(await back(`state=${state}&error=access_denied`)).not.toContain('invalid_state');
    expect(await back(`state=${state}&code=stolen-code`), 'CASA 1.3.2: state used again').toContain(
      'invalid_state',
    );
  });

  test('a backup code works once', async () => {
    const person = await member('ellis');
    const { backupCodes } = await withAuthenticator(person);
    const first = await challenge(person);
    expect(
      (await post(first, '/two-factor/verify-backup-code', { code: backupCodes[0] })).status,
    ).toBe(200);
    const again = await challenge(person);
    expect(
      (await post(again, '/two-factor/verify-backup-code', { code: backupCodes[0] })).status,
      'CASA 1.3.2: a backup code used again',
    ).toBeGreaterThanOrEqual(400);
    expect(await signedInAs(again)).toBeNull();
  });

  test('a password reset ends the account’s other sessions', async () => {
    const person = await member('flynn');
    const before = new Browser(() => app);
    expect((await before.signIn(person.email, person.password)).status).toBe(200);
    const asking = await askCode(person.email, 'forget-password');
    const reset = await post(asking, '/email-otp/reset-password', {
      email: person.email,
      otp: codeTo(person.email),
      password: 'flynn-password-2',
    });
    expect(reset.status).toBe(200);
    expect(await signedInAs(before), 'CASA 1.3.2: a session from before the reset').toBeNull();
  });
});

describe('CASA 1.3.3 out-of-band verifier randomness', () => {
  test('an emailed code draws every character evenly, redrawing bytes over 247', () => {
    // 248 = 8 × 31: bytes from there up would favour the first characters, so are drawn again.
    const bytes = [248, 255, 0, 30, 31, 247, 1, 2, 3, 40];
    const code = emailCode((into) => {
      into.set(bytes.splice(0, into.length));
      return into;
    });
    expect(code, 'CASA 1.3.3: rejection sampling').toBe('2Z2Z345B');
    const seen = new Set(Array.from({ length: 200 }, () => emailCode()));
    expect(seen.size, 'CASA 1.3.3: 200 codes, no repeat').toBe(200);
  });

  test('links, invites, states and hand-off codes are long random tokens', async () => {
    const firstSignIn = new URL(
      await firstSignInLinkFor('gale.guest@example.com'),
    ).searchParams.get('token')!;
    const invite = await inviteToken('hollis@example.com');
    const person = await member('ira');
    const id = (await harness.storage.accounts.byEmail(person.email))!.id;
    const reset = (await linkOf(await admin.json(`/v1/admin/people/${id}/reset-link`, {}))).match(
      /\/reset-password\/([^?]+)/,
    )![1]!;
    const browser = new Browser(() => app);
    expect((await browser.signIn(person.email, person.password)).status).toBe(200);
    const state = new URL(
      (await browser.request('/v1/connections/google/start', { method: 'POST' })).headers.get(
        'location',
      )!,
    ).searchParams.get('state')!;
    const handOff = (await phoneHandOff(person)).code;
    for (const [what, token, chars] of [
      ['first sign-in link (32 bytes)', firstSignIn, 43],
      ['invite (32 bytes)', invite, 43],
      ['reset link (24 bytes)', reset, 32],
      ['OAuth state (32 bytes)', state, 43],
      ['phone hand-off (32 bytes)', handOff, 43],
    ] as const)
      expect(token, `CASA 1.3.3: ${what}`).toMatch(new RegExp(`^[A-Za-z0-9_-]{${chars}}$`));
  });
});

describe('CASA 1.3.4 out-of-band verifier brute force', () => {
  test('once an address has had ten wrong codes, even the right one is refused', async () => {
    const person = await member('jules');
    const browser = await askCode(person.email);
    const wrong = wrongFor(codeTo(person.email));
    for (let i = 0; i < 10; i++)
      await post(browser, '/sign-in/email-otp', { email: person.email, otp: wrong });
    // A new code, as an attacker would ask for, is no way around the pause.
    const fresh = await askCode(person.email);
    expect(
      (await post(fresh, '/sign-in/email-otp', { email: person.email, otp: codeTo(person.email) }))
        .status,
      'CASA 1.3.4: the right code while paused',
    ).toBe(429);
  });

  test('long one-time tokens carry at least 192 bits', async () => {
    const bits = (token: string) => Math.floor((token.length * 6) / 8) * 8;
    const firstSignIn = new URL(await firstSignInLinkFor('kit.guest@example.com')).searchParams.get(
      'token',
    )!;
    const person = await member('lou');
    const id = (await harness.storage.accounts.byEmail(person.email))!.id;
    const reset = (await linkOf(await admin.json(`/v1/admin/people/${id}/reset-link`, {}))).match(
      /\/reset-password\/([^?]+)/,
    )![1]!;
    const invite = await inviteToken('marlo@example.com');
    expect(bits(firstSignIn), 'CASA 1.3.4: first sign-in link').toBe(256);
    expect(bits(invite), 'CASA 1.3.4: invite').toBe(256);
    expect(bits(reset), 'CASA 1.3.4: reset link').toBe(192);
  });
});

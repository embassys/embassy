/**
 * Signing in and signing up by email (D191): codes off until the admin
 * turns them on, sent only as the settings allow and the limits let through,
 * the same answer for any address, accounts made with a code or a password
 * when anyone may join, a password that signs nobody in until a code
 * confirms its address, the deployment's `beforeSignUp` and `checkPassword`,
 * and unconfirmed accounts deleted a day on. A code is eight capitals and
 * digits (D226), taken in any case and with spaces or dashes.
 */
import type { LimitedCall } from '@embassys/core';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { Browser, linkOf, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
const emails: { to: string[]; subject: string; text: string }[] = [];
const asked: LimitedCall[] = [];
/** Addresses the deployment's `beforeSignUp` refuses. */
const REFUSED = '@throwaway.example';
const BREACHED = 'password1234';

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  return new Response('unexpected', { status: 599 });
}

const owner = new Browser(() => app);

function post(browser: Browser, path: string, body: object) {
  return browser.json(`/api/auth${path}`, body);
}

/** The code in the last email to `to`, and how many emails it has had. */
function codeTo(to: string): string {
  const email = emails.findLast((e) => e.to.includes(to));
  const code = email?.text.match(/^([2-9A-HJKMNP-Z]{8})$/m)?.[1];
  if (!code) throw new Error(`no code emailed to ${to}`);
  return code;
}
const sentTo = (to: string) => emails.filter((e) => e.to.includes(to)).length;

async function signedInAs(browser: Browser): Promise<string | null> {
  const me = await browser.request('/v1/me');
  return me.status === 200 ? ((await me.json()) as { email: string }).email : null;
}

async function info() {
  return (await (await new Browser(() => app).request('/app/api/sign-in')).json()) as {
    email_codes: boolean;
    email_sign_up: boolean;
  };
}

/** Asks for a sign-in code for `email` from a new browser, and that browser. */
async function askCode(email: string) {
  const browser = new Browser(() => app);
  const response = await post(browser, '/email-otp/send-verification-otp', {
    email,
    type: 'sign-in',
  });
  return { browser, response };
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    security: {
      // Records what it is asked and lets everything through: Embassy's own limits still count.
      throttle: (call) => {
        asked.push(call);
        return null;
      },
      checkPassword: async (password) =>
        password === BREACHED ? 'This password appears in known data breaches.' : null,
    },
    hooks: {
      beforeSignUp: async ({ email }) =>
        email.endsWith(REFUSED) ? 'Use an address you keep.' : null,
    },
  });
  app = embassy.app;
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  const accepted = await new Browser(() => app).json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect(accepted.status).toBe(200);
});
afterAll(() => harness.close());

describe('codes by email', () => {
  test('are off until the admin turns them on, which needs email', async () => {
    expect(await info()).toMatchObject({ email_codes: false, email_sign_up: false });
    expect((await askCode('max@example.com')).response.status).toBeGreaterThanOrEqual(400);
    expect((await owner.json('/v1/admin/email-codes/on', {})).status).toBe(400);
    expect((await owner.json('/v1/admin/email-sign-up/open', {})).status).toBe(400);
    const mail = await owner.json('/v1/admin/mail', {
      apiKey: 're_test',
      from: 'Embassy <auth@example.com>',
    });
    expect(mail.status).toBe(200);
    expect((await owner.json('/v1/admin/email-codes/on', {})).status).toBe(200);
    expect(await info()).toMatchObject({ email_codes: true, email_sign_up: false });
    expect(await (await owner.request('/v1/admin')).json()).toMatchObject({
      emailCodes: true,
      emailSignUp: 'invite',
    });
  });

  test('sign in to an account; any other address gets the same answer and no email', async () => {
    const before = emails.length;
    const stranger = await askCode('nobody@example.com');
    expect(stranger.response.status).toBe(200);
    expect(emails).toHaveLength(before);

    const max = await askCode('Max@Example.com');
    expect(await max.response.json()).toEqual(await stranger.response.json());
    expect(emails).toHaveLength(before + 1);
    expect(emails.at(-1)!.subject).toMatch(/^[2-9A-HJKMNP-Z]{8} is your code for /);
    expect(emails.at(-1)!.text).not.toMatch(/six|digit/i);
    // The deployment's limiter is asked by a hash of the address, never the address.
    const call = asked.findLast((one) => one.kind === 'sign-in-email');
    expect(call).toMatchObject({ kind: 'sign-in-email' });
    expect(JSON.stringify(call)).not.toContain('max@');

    const code = codeTo('max@example.com');
    const wrong = await post(max.browser, '/sign-in/email-otp', {
      email: 'max@example.com',
      otp: code === '2222AAAA' ? '3333BBBB' : '2222AAAA',
    });
    expect(wrong.status).toBe(400);
    // A nobody gets no code, so no code signs them in, nor makes them an account.
    const nobody = await post(stranger.browser, '/sign-in/email-otp', {
      email: 'nobody@example.com',
      otp: code,
    });
    expect(nobody.status).toBe(400);
    expect(await harness.storage.accounts.byEmail('nobody@example.com')).toBeNull();

    // Typed in lower case, with a dash, it is the code that was sent.
    const right = await post(max.browser, '/sign-in/email-otp', {
      email: 'max@example.com',
      otp: `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`,
    });
    expect(right.status).toBe(200);
    expect(await signedInAs(max.browser)).toBe('max@example.com');
    // A code works once.
    const again = await post(new Browser(() => app), '/sign-in/email-otp', {
      email: 'max@example.com',
      otp: code,
    });
    expect(again.status).toBe(400);
  });

  test('are emailed to one address a few times in 15 minutes at most', async () => {
    const before = sentTo('admin@example.com');
    for (let i = 0; i < 7; i++)
      expect((await askCode('admin@example.com')).response.status).toBe(200);
    expect(sentTo('admin@example.com') - before).toBe(5);
  });

  test('reset a forgotten password, ending the old sessions', async () => {
    const before = new Browser(() => app);
    expect((await before.signIn('max@example.com', 'member-password-1')).status).toBe(200);
    const asking = new Browser(() => app);
    const sent = await post(asking, '/email-otp/request-password-reset', {
      email: 'max@example.com',
    });
    expect(sent.status).toBe(200);
    const code = codeTo('max@example.com');
    const breached = await post(asking, '/email-otp/reset-password', {
      email: 'max@example.com',
      otp: code,
      password: BREACHED,
    });
    expect(breached.status).toBe(400);
    expect(((await breached.json()) as { code: string }).code).toBe('PASSWORD_COMPROMISED');
    const reset = await post(asking, '/email-otp/reset-password', {
      email: 'max@example.com',
      otp: ` ${code.slice(0, 4)} ${code.slice(4).toLowerCase()} `,
      password: 'max-new-password-1',
    });
    expect(reset.status, await reset.clone().text()).toBe(200);
    expect(await signedInAs(before)).toBeNull();
    expect(
      (await new Browser(() => app).signIn('max@example.com', 'max-new-password-1')).status,
    ).toBe(200);
  });

  test('pause an address after too many wrong codes, however they are typed', async () => {
    const { browser } = await askCode('max@example.com');
    const code = codeTo('max@example.com');
    const wrong = code === '2222AAAA' ? '3333-bbbb' : '2222-aaaa';
    let last = 0;
    for (let i = 0; i < 11; i++)
      last = (await post(browser, '/sign-in/email-otp', { email: 'max@example.com', otp: wrong }))
        .status;
    expect(last).toBe(429);
    // Paused, even the right code is refused for the hour.
    const right = await post(browser, '/sign-in/email-otp', {
      email: 'max@example.com',
      otp: code,
    });
    expect(right.status).toBe(429);
  });
});

describe('signing up by email', () => {
  test('is for invited people only until the admin opens it', async () => {
    const browser = new Browser(() => app);
    const refused = await post(browser, '/sign-up/email', {
      email: 'new@example.com',
      password: 'a-good-password',
      name: '',
    });
    expect(refused.status).toBe(400);
    expect((await owner.json('/v1/admin/email-sign-up/open', {})).status).toBe(200);
    expect(await info()).toMatchObject({ email_codes: true, email_sign_up: true });
  });

  test('with a code makes the account, confirmed, with a username', async () => {
    const { browser } = await askCode('Coder@Example.com');
    const made = await post(browser, '/sign-in/email-otp', {
      email: 'coder@example.com',
      otp: codeTo('coder@example.com'),
    });
    expect(made.status).toBe(200);
    expect(await signedInAs(browser)).toBe('coder@example.com');
    expect(await harness.storage.accounts.byEmail('coder@example.com')).toMatchObject({
      emailVerified: true,
      role: 'member',
      username: 'coder',
    });
  });

  test('with a password signs nobody in until a code confirms the address', async () => {
    const browser = new Browser(() => app);
    const breached = await post(browser, '/sign-up/email', {
      email: 'pat@example.com',
      password: BREACHED,
      name: '',
    });
    expect(breached.status).toBe(400);
    const signedUp = await post(browser, '/sign-up/email', {
      email: 'pat@example.com',
      password: 'pats-password-1',
      name: '',
    });
    expect(signedUp.status).toBe(200);
    expect(((await signedUp.json()) as { token: unknown }).token).toBeNull();
    const first = codeTo('pat@example.com');
    expect(await signedInAs(browser)).toBeNull();

    // The password alone is refused, and sends a new code.
    const early = await browser.signIn('pat@example.com', 'pats-password-1');
    expect(early.status).toBe(403);
    expect(((await early.json()) as { code: string }).code).toBe('EMAIL_NOT_VERIFIED');
    const code = codeTo('pat@example.com');
    expect(code).not.toBe(first);

    const confirmed = await post(browser, '/email-otp/verify-email', {
      email: 'pat@example.com',
      otp: code.toLowerCase(),
    });
    expect(confirmed.status).toBe(200);
    expect(await signedInAs(browser)).toBe('pat@example.com');
    expect((await new Browser(() => app).signIn('pat@example.com', 'pats-password-1')).status).toBe(
      200,
    );
  });

  test('again with an address that has an account answers the same, and tells its owner', async () => {
    const before = sentTo('max@example.com');
    const browser = new Browser(() => app);
    const existing = await post(browser, '/sign-up/email', {
      email: 'max@example.com',
      password: 'someone-elses-1',
      name: '',
    });
    const fresh = await post(browser, '/sign-up/email', {
      email: 'fresh@example.com',
      password: 'someone-elses-1',
      name: '',
    });
    expect(existing.status).toBe(fresh.status);
    const shape = (body: unknown) => Object.keys((body as { user: object }).user).sort();
    expect(shape(await existing.json())).toEqual(shape(await fresh.json()));
    expect(sentTo('max@example.com')).toBe(before + 1);
    expect(emails.findLast((e) => e.to.includes('max@example.com'))!.subject).toBe(
      'You already have an account',
    );
    // Max's password still works.
    expect(
      (await new Browser(() => app).signIn('max@example.com', 'max-new-password-1')).status,
    ).toBe(200);
  });

  test('a code for an address someone else signed up with takes away their password', async () => {
    const squatter = new Browser(() => app);
    await post(squatter, '/sign-up/email', {
      email: 'victim@example.com',
      password: 'squatters-password',
      name: '',
    });
    const { browser } = await askCode('victim@example.com');
    const claimed = await post(browser, '/sign-in/email-otp', {
      email: 'victim@example.com',
      otp: codeTo('victim@example.com'),
    });
    expect(claimed.status).toBe(200);
    expect(await signedInAs(browser)).toBe('victim@example.com');
    expect(
      (await new Browser(() => app).signIn('victim@example.com', 'squatters-password')).status,
    ).toBe(401);
  });

  test('asks the deployment first, and shows its refusal', async () => {
    const browser = new Browser(() => app);
    const password = await post(browser, '/sign-up/email', {
      email: `pat${REFUSED}`,
      password: 'a-good-password',
      name: '',
    });
    expect(password.status).toBe(400);
    expect(await password.json()).toMatchObject({
      code: 'sign_up_refused',
      message: 'Use an address you keep.',
    });
    const { browser: coder } = await askCode(`coder${REFUSED}`);
    const code = await post(coder, '/sign-in/email-otp', {
      email: `coder${REFUSED}`,
      otp: codeTo(`coder${REFUSED}`),
    });
    expect(code.status).toBe(400);
    expect(await harness.storage.accounts.byEmail(`coder${REFUSED}`)).toBeNull();
  });

  test('an address never confirmed is deleted a day on', async () => {
    await post(new Browser(() => app), '/sign-up/email', {
      email: 'gone@example.com',
      password: 'never-confirmed-1',
      name: '',
    });
    const gone = await harness.storage.accounts.byEmail('gone@example.com');
    expect(gone).toMatchObject({ emailVerified: false });
    expect((await embassy.runJobs()).unconfirmed).toBe(0);
    const report = await embassy.runJobs(new Date(Date.now() + 25 * 60 * 60 * 1000));
    expect(report.unconfirmed).toBeGreaterThanOrEqual(1);
    expect(await harness.storage.accounts.byEmail('gone@example.com')).toBeNull();
    const signIns = await harness.db.select().from(schema.account);
    expect(signIns.filter((row) => row.userId === gone!.id)).toEqual([]);
  });
});

describe('the deployment’s password check', () => {
  test('refuses a password at an invite too', async () => {
    const link = await linkOf(
      await owner.json('/v1/admin/invites', { email: 'sam@example.com', role: 'member' }),
    );
    const accepted = await new Browser(() => app).json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Sam',
      password: BREACHED,
    });
    expect(accepted.status).toBe(400);
  });
});

/**
 * Guests (D129): the request email to someone the `onUnknownEmail` hook
 * added is its own kind, with links that decline the request and stop such
 * emails without signing in; an address that opted out is refused as an
 * unknown one, before the hook; the asker sees that the owner has no account
 * yet; and the scheduled job deletes a guest nobody needs once
 * `guestRetentionDays` pass.
 */
import { RESEND_ENDPOINT } from '@embassys/mail';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { ADMIN, assistantToken, BASE, Browser, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const DAY_MS = 24 * 60 * 60 * 1000;

interface Sent {
  to: string[];
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
let token: string;
const emails: Sent[] = [];
const hooked: string[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as Sent);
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

/** Asks `to` for their email; the tool's result. */
function ask(to: string, query = 'invoice') {
  return toolCall(() => app, token, 'read_email', { target: to, query_search: query });
}

/** The last email to `to`. */
function lastTo(to: string): Sent {
  const email = emails.findLast((e) => e.to.includes(to));
  if (!email) throw new Error(`nothing emailed to ${to}`);
  return email;
}

/** The link in an email on the line after the one that starts with `before`. */
function linkAfter(email: Sent, before: string): string {
  const lines = email.text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(before));
  const link = lines.slice(at + 1).find((line) => line.startsWith(`${BASE}/`));
  if (at < 0 || !link) throw new Error(`no link after "${before}"`);
  return link;
}

const declineLink = (email: Sent) => linkAfter(email, 'Nothing is shared unless you approve');
const unsubscribeLink = (email: Sent) => linkAfter(email, 'To stop requests from');

async function requestStatus(id: string) {
  const response = await admin.request(`/v1/requests/${id}`);
  return (await response.json()) as { status: string; owner_status?: string };
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0, quickRetries: false },
    clients: {
      mobileApps: [
        {
          platform: 'ios',
          bundleId: 'ai.embassys.app',
          callbackScheme: 'com.embassys.ios',
          storeUrl: 'https://apps.apple.com/app/id1',
        },
      ],
    },
    hooks: {
      onUnknownEmail: async ({ email }, ctx) => {
        hooked.push(email);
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
  expect(
    (await admin.json('/v1/admin/mail', { apiKey: 're_test', from: 'Embassy <a@example.com>' }))
      .status,
  ).toBe(200);
  token = await assistantToken(() => app, admin, CLIENT, CALLBACK);
});
afterAll(async () => {
  await embassy.idle();
  await harness.close();
});

describe('a request to a guest', () => {
  let requestId: string;

  test('is its own email: who asks by address, a first sign-in link, decline and stop', async () => {
    const asked = await ask('guest@example.org');
    requestId = asked.request_id as string;
    await embassy.idle();
    const email = lastTo('guest@example.org');
    expect(email.subject).toBe(`${ADMIN.name} wants to read your emails matching a search`);
    expect(email.text).toContain(`${ADMIN.name} (${ADMIN.email}) uses an AI assistant`);
    expect(email.text).toContain("You don't have an account on");
    // Nothing the assistant wrote.
    expect(email.text).not.toContain('invoice');
    expect(email.text).toContain(`${BASE}/api/auth/first-sign-in?token=`);
    expect(declineLink(email)).toMatch(`${BASE}/requests/${requestId}/decline?t=`);
    expect(unsubscribeLink(email)).toMatch(`${BASE}/unsubscribe?t=`);
    expect(email.text).toContain('iPhone: https://apps.apple.com/app/id1');
    expect(email.headers).toEqual({
      'List-Unsubscribe': `<${unsubscribeLink(email)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  test('the asker hears the owner has no account yet and was emailed', async () => {
    const again = await ask('guest@example.org');
    expect(again).toMatchObject({ status: 'waiting', owner_status: 'invited' });
    expect(again.message).toContain("doesn't have an account yet and was emailed");
    expect(await requestStatus(requestId)).toMatchObject({
      status: 'pending',
      owner_status: 'invited',
    });
  });

  test('is declined from its link without signing in, once, after a page that asks', async () => {
    const link = declineLink(lastTo('guest@example.org'));
    const visitor = new Browser(() => app);
    const page = await visitor.request(link);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`Decline ${ADMIN.name}’s request?`);
    expect(html).toContain('method="post"');
    // Opening the page changed nothing.
    expect((await requestStatus(requestId)).status).toBe('pending');

    const declined = await visitor.form(link.slice(BASE.length), {});
    expect(declined.status).toBe(200);
    const after = await declined.text();
    expect(after).toContain('Declined');
    expect(after).toContain('/unsubscribe?t=');
    const status = await requestStatus(requestId);
    expect(status.status).toBe('denied');
    // Answered: the owner status goes with the wait.
    expect(status.owner_status).toBeUndefined();

    const twice = await visitor.form(link.slice(BASE.length), {});
    expect(twice.status).toBe(400);
    expect(await twice.text()).toContain('no longer waits');
  });

  test('a decline link opens only its own request, and only as this server made it', async () => {
    await ask('guest@example.org', 'receipts');
    await embassy.idle();
    const link = new URL(declineLink(lastTo('guest@example.org')));
    const visitor = new Browser(() => app);
    const elsewhere = link.pathname.replace(/requests\/[^/]+/, `requests/${requestId}`);
    expect((await visitor.request(`${elsewhere}${link.search}`)).status).toBe(400);
    const forged = `${link.pathname}?t=${encodeURIComponent(`${link.searchParams.get('t')}x`)}`;
    expect((await visitor.form(forged, {})).status).toBe(400);
  });

  test('stopping one person’s requests lapses theirs, and they are refused as for nobody', async () => {
    const waiting = (await ask('guest@example.org', 'receipts')).request_id as string;
    const link = unsubscribeLink(lastTo('guest@example.org'));
    const visitor = new Browser(() => app);
    const page = await visitor.request(link);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`Stop requests from ${ADMIN.name}`);
    expect(html).toContain('Stop all requests on');
    expect((await requestStatus(waiting)).status).toBe('pending');

    const stopped = await visitor.form(link.slice(BASE.length), { choice: 'asker' });
    expect(stopped.status).toBe(200);
    expect(await stopped.text()).toContain(`requests from ${ADMIN.name} any more`);
    await embassy.idle();
    expect((await requestStatus(waiting)).status).toBe('expired');

    // The guest's account is there, but they are not found for this asker.
    const sent = emails.length;
    expect(JSON.stringify(await ask('guest@example.org', 'anything'))).toContain(
      'target_not_found',
    );
    await embassy.idle();
    expect(emails).toHaveLength(sent);
    expect(hooked).toEqual(['guest@example.org']);
  });

  test('a made-up unsubscribe link changes nothing', async () => {
    const visitor = new Browser(() => app);
    expect((await visitor.request('/unsubscribe?t=v1.nope.nope')).status).toBe(400);
    expect(
      (await visitor.form('/unsubscribe?t=v1.nope.nope', { 'List-Unsubscribe': 'One-Click' }))
        .status,
    ).toBe(400);
  });
});

describe('a guest nobody needs', () => {
  test('is deleted by the job once no request was open for 30 days, the audit trail kept', async () => {
    const asked = await ask('passing@example.org');
    const id = asked.request_id as string;
    await embassy.idle();
    // A mail client's one-click unsubscribe: every request stops.
    const link = unsubscribeLink(lastTo('passing@example.org'));
    const oneClick = await new Browser(() => app).form(link.slice(BASE.length), {
      'List-Unsubscribe': 'One-Click',
    });
    expect(oneClick.status).toBe(200);
    expect((await requestStatus(id)).status).toBe('expired');
    const guest = await harness.storage.accounts.byEmail('passing@example.org');
    expect(guest).toMatchObject({ guest: true });

    // Not yet: the request ended today.
    expect(await embassy.runJobs(new Date(Date.now() + 29 * DAY_MS))).toMatchObject({ guests: 0 });
    expect(await harness.storage.accounts.find(guest!.id)).not.toBeNull();
    const report = await embassy.runJobs(new Date(Date.now() + 31 * DAY_MS));
    // This one, and the guest above, whose requests all ended today too.
    expect(report.guests).toBe(2);
    expect(await harness.storage.accounts.find(guest!.id)).toBeNull();
    expect(
      await harness.storage.system.audit.list({
        subjectType: 'permission',
        subjectId: id,
        limit: 5,
      }),
    ).not.toEqual([]);
    // The admin, who signs in, stays.
    expect(await harness.storage.accounts.byEmail(ADMIN.email)).not.toBeNull();
  });

  test('an address that opted out stays refused once the guest is gone, before the hook', async () => {
    expect(JSON.stringify(await ask('passing@example.org', 'again'))).toContain('target_not_found');
    expect(hooked.filter((email) => email === 'passing@example.org')).toHaveLength(1);
    // Someone who never opted out is asked as before.
    expect(await ask('fresh@example.org')).toMatchObject({
      status: 'waiting',
      owner_status: 'invited',
    });
  });
});

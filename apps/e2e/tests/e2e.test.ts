/**
 * Hermetic end-to-end test suite (`pnpm e2e`):
 * Drives the real Embassy server, real browser UI in Chromium (Playwright),
 * real official MCP client (`@modelcontextprotocol/client`), real MCP App
 * cards (`@embassys/card-host`, light & dark), and standalone local mock
 * provider HTTP servers (`@embassys/mock-*`) with zero secrets and zero
 * external network calls.
 *
 * Targets (`E2E_TARGET`):
 * - `node` (default): full suite with all provider mocks wired via `connectorFetch` & `publicFetch`.
 * - `cloudflare`: built Cloudflare Worker in `workerd` + local D1 (server/UI/auth/MCP/card journeys).
 * - `docker`: built Docker image + Postgres 17 (server/UI/auth/MCP/card journeys).
 */
import { openCardHost, type CardHost } from '@embassys/card-host';
import { sha256 } from '@embassys/connector-manifest';
import { people } from '@embassys/people';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import {
  connectAssistant,
  gotoHydrated,
  launchBrowser,
  openPersonBrowser,
  renderToolCardBothThemes,
  startE2eTarget,
  waitHydrated,
  type PersonBrowser,
  type RunningE2eTarget,
} from '../src/index.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const KAI_PASSWORD = 'kai-e2e-password-1';
const NOOR_PASSWORD = 'noor-e2e-password-1';

function isoOffset(daysFromNow: number, hourUtc = 9, minuteUtc = 0): string {
  const date = new Date(Date.now() + daysFromNow * DAY_MS);
  date.setUTCHours(hourUtc, minuteUtc, 0, 0);
  return date.toISOString();
}

function dayOffset(daysFromNow: number): string {
  return new Date(Date.now() + daysFromNow * DAY_MS).toISOString().slice(0, 10);
}

/** Completes a real browser OAuth2 redirect + callback for `connector` via our local HTTP mock server. */
async function connectProviderInBrowser(
  person: PersonBrowser,
  target: RunningE2eTarget,
  connector: 'google' | 'microsoft' | 'todoist',
  loginHint?: string,
): Promise<void> {
  const res = await person.api(`/v1/connections/${connector}/start`, {
    method: 'POST',
    json: {},
  });
  let location: string | null = null;
  if (res.status === 302 || res.status === 303) {
    location = res.headers.get('location');
  } else if (res.status === 200) {
    const body = (await res.json()) as {
      authorization_url?: string;
      url?: string;
      redirect_url?: string;
    };
    location = body.authorization_url ?? body.url ?? body.redirect_url ?? null;
  }
  expect(
    location,
    `unexpected /v1/connections/${connector}/start status ${res.status}`,
  ).toBeTruthy();
  const authorizeUrl = new URL(location!);
  if (loginHint) authorizeUrl.searchParams.set('login_hint', loginHint);
  await person.page.goto(authorizeUrl.toString());
  await waitHydrated(person.page);
  expect(person.page.url().startsWith(target.baseUrl)).toBe(true);
  await allowReads(person);
}

/**
 * Allows the reads on every account the person has connected, for all their
 * agents, as they would in their settings: every tool asks by default (D289).
 */
async function allowReads(person: PersonBrowser): Promise<void> {
  const listed = await person.api('/v1/connections');
  expect(listed.status).toBe(200);
  const connections = (await listed.json()) as {
    id: string;
    tools?: { id: string; effect: string; default: boolean }[];
  }[];
  for (const connection of connections)
    for (const tool of connection.tools ?? [])
      if (tool.effect === 'read' && tool.default) {
        const set = await person.api(
          `/v1/connections/${encodeURIComponent(connection.id)}/tools/${encodeURIComponent(tool.id)}`,
          { method: 'PUT', json: { state: 'allowed' } },
        );
        expect(set.status, `allowing ${tool.id}`).toBe(200);
      }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function structuredOf(
  result: Awaited<ReturnType<Awaited<ReturnType<typeof connectAssistant>>['client']['callTool']>>,
) {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

function recordsOf(
  result: Awaited<ReturnType<Awaited<ReturnType<typeof connectAssistant>>['client']['callTool']>>,
) {
  const sc = structuredOf(result);
  const data = sc.data as { records?: Record<string, unknown>[] } | undefined;
  return data?.records ?? [];
}

/**
 * Calls a write MCP tool for the owner's own assistant. If the server holds
 * the action for confirmation (D263/D264), approves the review through
 * `/v1/reviews/:id` and follows the execution to its receipt.
 */
async function callOwnWrite(
  person: PersonBrowser,
  client: Awaited<ReturnType<typeof connectAssistant>>['client'],
  name: string,
  args: Record<string, unknown>,
) {
  let result = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} failed: ${JSON.stringify(result.content)}`).not.toBe(true);
  const sc = structuredOf(result);
  if (sc.status === 'pending_review' || sc.status === 'waiting') {
    const reviewId = str(sc.review_id) || null;
    const requestId = str(sc.request_id) || null;
    if (reviewId) {
      const confirmed = await person.api(`/v1/reviews/${reviewId}`, {
        method: 'POST',
        json: { approve: true },
      });
      expect(confirmed.ok, `review ${reviewId} failed: ${confirmed.status}`).toBe(true);
    } else if (requestId) {
      const approved = await person.api(`/v1/requests/${requestId}/approve`, {
        method: 'POST',
        json: { guardrails: { before_release: false } },
      });
      expect(approved.ok, `request ${requestId} failed: ${approved.status}`).toBe(true);
    }
    result = await client.callTool({ name, arguments: args });
    expect(result.isError, `${name} follow failed: ${JSON.stringify(result.content)}`).not.toBe(
      true,
    );
  }
  return result;
}

let target: RunningE2eTarget;
let browser: Browser;
let cardHost: CardHost;
let kai: PersonBrowser;
let noor: PersonBrowser;
let kaiAssistant: Awaited<ReturnType<typeof connectAssistant>>;
let noorAssistant: Awaited<ReturnType<typeof connectAssistant>>;

beforeAll(async () => {
  target = await startE2eTarget();
  [browser, cardHost] = await Promise.all([launchBrowser(), openCardHost()]);
  kai = await openPersonBrowser(browser, target);
  noor = await openPersonBrowser(browser, target);

  // Seed fresh relative-date data into local mock servers so reads work on any calendar day.
  target.mocks.google.provider.addEvent(people.kai.email, {
    id: 'e2e-kai-dentist',
    calendarId: 'primary',
    status: 'confirmed',
    summary: 'E2E Dentist Appointment',
    location: 'Clinic 4B',
    start: { dateTime: isoOffset(1, 10, 0), timeZone: 'UTC' },
    end: { dateTime: isoOffset(1, 10, 45), timeZone: 'UTC' },
  });
  target.mocks.google.provider.addMessage(people.kai.email, {
    id: 'e2e-kai-mail-1',
    threadId: 'e2e-thread-1',
    from: `${people.ann.name} <${people.ann.email}>`,
    to: [people.kai.email],
    subject: 'E2E Quarterly Roadmap',
    snippet: 'Roadmap milestones for next quarter.',
    receivedAt: isoOffset(-1, 12, 0),
    bodyText: 'Here are the E2E quarterly roadmap milestones.',
    attachments: [
      {
        id: 'e2e-att-1',
        filename: 'roadmap.txt',
        mimeType: 'text/plain',
        content: new TextEncoder().encode('Milestone 1: Hermetic E2E.\n'),
      },
    ],
  });
  target.mocks.google.provider.addEvent(people.noor.email, {
    id: 'e2e-noor-studio',
    calendarId: 'primary',
    status: 'confirmed',
    summary: 'E2E Noor Design Critique',
    location: 'Secret Studio 9',
    start: { dateTime: isoOffset(2, 14, 0), timeZone: 'UTC' },
    end: { dateTime: isoOffset(2, 15, 0), timeZone: 'UTC' },
  });
  target.mocks.microsoft.provider.addEvent(people.kai.email, {
    id: 'e2e-ms-sync',
    calendarId: 'cal-default-kai',
    subject: 'E2E Outlook Sync',
    location: 'Room M1',
    startUtc: isoOffset(1, 15, 0),
    endUtc: isoOffset(1, 15, 30),
    showAs: 'busy',
    originalStartTimeZone: 'UTC',
  });
  target.mocks.microsoft.provider.addMessage(people.kai.email, {
    id: 'e2e-ms-mail-1',
    subject: 'E2E Outlook Memo',
    from: people.bob.email,
    to: [people.kai.email],
    receivedDateTime: isoOffset(-1, 11, 0),
    bodyPreview: 'Memo from Outlook test mailbox.',
    bodyText: 'Full Outlook memo body for E2E verification.',
  });
  target.mocks.todoist.provider.addTask(people.kai.email, {
    id: 'e2e-task-1',
    content: 'E2E Finish Release Checklist',
    description: 'Verify every connector mock',
    project_id: 'proj-work',
    due: { date: dayOffset(2), string: dayOffset(2) },
    priority: 4,
    labels: ['release'],
    checked: false,
    is_deleted: false,
    added_at: isoOffset(-1, 8, 0),
  });
}, 300_000);

afterAll(async () => {
  await kaiAssistant?.close().catch(() => undefined);
  await noorAssistant?.close().catch(() => undefined);
  await kai?.close().catch(() => undefined);
  await noor?.close().catch(() => undefined);
  await cardHost?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  await target?.close().catch(() => undefined);
}, 60_000);

describe('Embassy E2E suite', { timeout: 60_000 }, () => {
  test('1. setup and Better Auth sign-in through the real web app', async () => {
    // Visiting /app/home before setup redirects to /app/setup.
    await gotoHydrated(kai.page, `${target.baseUrl}/app/setup`);
    // A new server's setup page has no failed request to report.
    await kai.page.waitForLoadState('networkidle');
    expect(await kai.page.getByText('Error details').count()).toBe(0);
    await kai.page.locator('input[name="secret"]').fill(target.secret);
    await kai.page.locator('input[name="serverName"]').fill('Embassy E2E');
    await kai.page.locator('input[name="name"]').fill(people.kai.name);
    await kai.page.locator('input[name="username"]').fill(people.kai.handle);
    await kai.page.locator('input[name="email"]').fill(people.kai.email);
    await kai.page.locator('input[name="password"]').fill(KAI_PASSWORD);
    await kai.page.getByRole('button', { name: 'Create the admin account' }).click();

    await kai.page.waitForURL((url) => url.pathname.startsWith('/app/admin'), { timeout: 20_000 });
    await waitHydrated(kai.page);

    // Sign out via API and verify real Better Auth sign-in through /app/login UI.
    const signedOut = await kai.api('/api/auth/sign-out', { method: 'POST', json: {} });
    expect(signedOut.ok).toBe(true);

    await gotoHydrated(kai.page, `${target.baseUrl}/app/home`);
    expect(new URL(kai.page.url()).pathname).toBe('/app/login');
    await kai.page.locator('input[name="email"]').fill(people.kai.email);
    await kai.page.getByRole('button', { name: 'Continue' }).click();
    await kai.page.locator('input[name="password"]').waitFor();
    await kai.page.locator('input[name="password"]').fill(KAI_PASSWORD);
    await kai.page.getByRole('button', { name: 'Sign in' }).click();

    await kai.page.waitForURL((url) => url.pathname.startsWith('/app/home'), { timeout: 20_000 });
    await waitHydrated(kai.page);
    expect(kai.errors).toEqual([]);
  });

  test('2. assistant OAuth (DCR + consent + PKCE), MCP waiting flow and Card Host render', async () => {
    const regOn = await kai.api('/v1/admin/assistants/registration/on', {
      method: 'POST',
      json: {},
    });
    expect(regOn.status).toBe(200);

    kaiAssistant = await connectAssistant(target, kai, 'E2E Kai Assistant');
    const { tools } = await kaiAssistant.client.listTools();
    expect(tools.map((t) => t.name)).toContain('read_calendar');

    // Before connecting Google, read_calendar returns waiting with a link and renders its card.
    const args = { show_titles: true };
    const waiting = await kaiAssistant.client.callTool({ name: 'read_calendar', arguments: args });
    expect(waiting.isError).not.toBe(true);
    expect(structuredOf(waiting)).toMatchObject({ status: 'waiting' });

    const rendered = await renderToolCardBothThemes({
      host: cardHost,
      client: kaiAssistant.client,
      toolName: 'read_calendar',
      input: args,
      result: waiting,
      screenshotPrefix: 'not-connected',
    });
    expect(rendered.lightText.length).toBeGreaterThan(0);
    expect(rendered.darkText.length).toBeGreaterThan(0);
  });

  test('3. Google full browser OAuth connect, Calendar/Gmail/Docs tools, token refresh and Card Host', async (ctx) => {
    if (!target.mocksWired) {
      ctx.skip();
      return;
    }

    // Configure Google OAuth client in admin API.
    const saved = await kai.api('/v1/admin/connectors/google', {
      method: 'POST',
      json: {
        clientId: target.mocks.google.provider.clientId,
        clientSecret: target.mocks.google.provider.clientSecret,
      },
    });
    expect(saved.status).toBe(200);

    // Connect Kai's Google account through real browser OAuth redirect -> mock-google -> callback.
    await connectProviderInBrowser(kai, target, 'google', people.kai.email);
    const conns = (await (await kai.api('/v1/connections')).json()) as {
      connector_slug: string;
      status: string;
    }[];
    expect(
      conns.some((c) => c.connector_slug === 'google_calendar' && c.status === 'connected'),
    ).toBe(true);

    // Force an expired access token so the first Google read must transparently refresh via mock-google.
    await target.expireAccessToken?.('google');
    target.mocks.google.clearRequests();

    const calArgs = {
      from: isoOffset(0, 0, 0),
      to: isoOffset(5, 0, 0),
      show_titles: true,
    };
    const calRead = await kaiAssistant.client.callTool({
      name: 'read_calendar',
      arguments: calArgs,
    });
    expect(calRead.isError).not.toBe(true);
    expect(
      target.mocks.google.requests.some((r) => r.method === 'POST' && r.path === '/token'),
      'expected expired access token to trigger OAuth refresh at mock-google',
    ).toBe(true);
    expect(recordsOf(calRead).some((e) => e.title === 'E2E Dentist Appointment')).toBe(true);

    // Render live calendar card in Chromium (light & dark).
    const card = await renderToolCardBothThemes({
      host: cardHost,
      client: kaiAssistant.client,
      toolName: 'read_calendar',
      input: calArgs,
      result: calRead,
      screenshotPrefix: 'google-calendar',
    });
    expect(card.lightText).toContain('E2E Dentist Appointment');
    expect(card.darkText).toContain('E2E Dentist Appointment');

    // Write, update, and delete a calendar event end-to-end.
    const createdEvent = await callOwnWrite(kai, kaiAssistant.client, 'write_calendar', {
      from: isoOffset(3, 16, 0),
      to: isoOffset(3, 16, 30),
      title: 'E2E Created Focus Block',
      timezone: 'UTC',
    });
    const eventId = (structuredOf(createdEvent).data as { event_id?: string })?.event_id;
    expect(eventId).toBeTruthy();

    await callOwnWrite(kai, kaiAssistant.client, 'update_calendar', {
      event_id: eventId,
      title: 'E2E Renamed Focus Block',
    });

    await callOwnWrite(kai, kaiAssistant.client, 'update_calendar', {
      event_id: eventId,
      delete: true,
    });

    // Gmail read + send.
    const mailRead = await kaiAssistant.client.callTool({
      name: 'read_email',
      arguments: { query_search: 'Roadmap' },
    });
    expect(mailRead.isError).not.toBe(true);
    expect(recordsOf(mailRead).some((m) => m.subject === 'E2E Quarterly Roadmap')).toBe(true);

    await callOwnWrite(kai, kaiAssistant.client, 'send_email', {
      to: people.ann.email,
      subject: 'E2E Hello',
      body: 'Sent from hermetic E2E suite.',
    });

    // Google Docs create, append and read back.
    const docCreated = await callOwnWrite(kai, kaiAssistant.client, 'write_doc', {
      action: 'create',
      title: 'E2E Spec Doc',
      content: '# E2E Spec\n\nInitial paragraph.',
    });
    const docId = (structuredOf(docCreated).data as { document_id?: string })?.document_id;
    expect(docId).toBeTruthy();

    await callOwnWrite(kai, kaiAssistant.client, 'write_doc', {
      action: 'append',
      document: docId,
      content: 'Appended E2E line.',
    });

    const docRead = await kaiAssistant.client.callTool({
      name: 'read_doc',
      arguments: { query_search: 'Initial', document: docId },
    });
    expect(docRead.isError).not.toBe(true);
    const docText = str(recordsOf(docRead)[0]?.body_text);
    expect(docText).toContain('Initial paragraph.');
    expect(docText).toContain('Appended E2E line.');
  });

  test('4. Microsoft and Todoist full browser OAuth connect and MCP tools', async (ctx) => {
    if (!target.mocksWired) {
      ctx.skip();
      return;
    }

    // Configure & connect Microsoft via real browser OAuth redirect -> mock-microsoft.
    expect(
      (
        await kai.api('/v1/admin/connectors/microsoft', {
          method: 'POST',
          json: {
            clientId: target.mocks.microsoft.provider.clientId,
            clientSecret: target.mocks.microsoft.provider.clientSecret,
          },
        })
      ).status,
    ).toBe(200);
    await connectProviderInBrowser(kai, target, 'microsoft', people.kai.email);

    // Merged read_calendar now returns BOTH Google and Outlook events.
    const mergedCal = await kaiAssistant.client.callTool({
      name: 'read_calendar',
      arguments: { from: isoOffset(0, 0, 0), to: isoOffset(4, 0, 0), show_titles: true },
    });
    expect(mergedCal.isError).not.toBe(true);
    const titles = recordsOf(mergedCal).map((e) => e.title);
    expect(titles).toContain('E2E Dentist Appointment');
    expect(titles).toContain('E2E Outlook Sync');

    // Outlook mail search.
    const msMail = await kaiAssistant.client.callTool({
      name: 'read_email',
      arguments: { query_search: 'Outlook' },
    });
    expect(msMail.isError).not.toBe(true);
    expect(recordsOf(msMail).some((m) => m.subject === 'E2E Outlook Memo')).toBe(true);

    // Configure & connect Todoist via real browser OAuth redirect -> mock-todoist.
    expect(
      (
        await kai.api('/v1/admin/connectors/todoist', {
          method: 'POST',
          json: {
            clientId: target.mocks.todoist.provider.clientId,
            clientSecret: target.mocks.todoist.provider.clientSecret,
          },
        })
      ).status,
    ).toBe(200);
    await connectProviderInBrowser(kai, target, 'todoist');

    const listedTasks = await kaiAssistant.client.callTool({
      name: 'read_tasks',
      arguments: { project: 'Work' },
    });
    expect(listedTasks.isError).not.toBe(true);
    expect(recordsOf(listedTasks).some((t) => t.title === 'E2E Finish Release Checklist')).toBe(
      true,
    );

    const addedTask = await callOwnWrite(kai, kaiAssistant.client, 'write_task', {
      title: 'E2E Added Task',
      project: 'Inbox',
      priority: 3,
    });
    const taskId = (structuredOf(addedTask).data as { task_id?: string })?.task_id;
    expect(taskId).toBeTruthy();

    await callOwnWrite(kai, kaiAssistant.client, 'update_task', {
      task_id: taskId,
      completed: true,
    });
  });

  test('5. search windows restrict reads and require approval outside the window', async (ctx) => {
    if (!target.mocksWired) {
      ctx.skip();
      return;
    }

    const conns = (await (await kai.api('/v1/connections')).json()) as {
      id: string;
      connector_slug: string;
    }[];
    const gmailConn = conns.find((c) => c.connector_slug === 'google_gmail');
    expect(gmailConn).toBeTruthy();

    // Restrict Gmail to the last 7 days.
    const patched = await kai.api(`/v1/connections/${gmailConn!.id}`, {
      method: 'PATCH',
      json: { search_window: { from: '-P7D', to: null } },
    });
    expect(patched.status).toBe(200);

    // A read explicitly asking for dates older than the window waits for approval.
    const outside = await kaiAssistant.client.callTool({
      name: 'read_email',
      arguments: { query_search: 'date:[2020-01-01 TO 2020-01-31]' },
    });
    expect(outside.isError).not.toBe(true);
    expect(structuredOf(outside)).toMatchObject({ status: 'waiting' });

    // Remove the window cleanly afterwards.
    const cleared = await kai.api(`/v1/connections/${gmailConn!.id}`, {
      method: 'PATCH',
      json: { search_window: { from: null, to: null } },
    });
    expect(cleared.status).toBe(200);
  });

  test('6. two-person sharing: invite, browser approve with narrowed fields, decline, end access and activity UI', async () => {
    // Kai invites Noor and Noor joins through /v1/invites/accept + signs in in her own Chromium context.
    const inviteRes = await kai.api('/v1/admin/invites', {
      method: 'POST',
      json: { email: people.noor.email, role: 'member' },
    });
    expect(inviteRes.ok).toBe(true);
    const invite = (await inviteRes.json()) as { link?: { url: string } };
    const inviteToken = invite.link?.url.split('/').at(-1);
    expect(inviteToken).toBeTruthy();

    const accepted = await noor.api('/v1/invites/accept', {
      method: 'POST',
      json: { token: inviteToken, name: people.noor.name, password: NOOR_PASSWORD },
    });
    expect(accepted.ok).toBe(true);

    // Noor signs in via the real login page and sets her username.
    await gotoHydrated(noor.page, `${target.baseUrl}/app/login`);
    await noor.page.locator('input[name="email"]').fill(people.noor.email);
    await noor.page.getByRole('button', { name: 'Continue' }).click();
    await noor.page.locator('input[name="password"]').waitFor();
    await noor.page.locator('input[name="password"]').fill(NOOR_PASSWORD);
    await noor.page.getByRole('button', { name: 'Sign in' }).click();
    await noor.page.waitForURL(
      (url) => url.pathname.startsWith('/app/') && !url.pathname.startsWith('/app/login'),
      { timeout: 20_000 },
    );
    await waitHydrated(noor.page);

    expect(
      (
        await noor.api('/v1/me', {
          method: 'PATCH',
          json: { handle: people.noor.handle },
        })
      ).status,
    ).toBe(200);
    noorAssistant = await connectAssistant(target, noor, 'E2E Noor Assistant');

    if (!target.mocksWired) return;

    // Noor connects her Google account via real browser OAuth redirect.
    await connectProviderInBrowser(noor, target, 'google', people.noor.email);

    // 6a. Kai's assistant asks for Noor's calendar -> waits.
    const askNoor = await kaiAssistant.client.callTool({
      name: 'read_calendar',
      arguments: {
        target: people.noor.handle,
        from: isoOffset(1, 0, 0),
        to: isoOffset(4, 0, 0),
        show_titles: true,
      },
    });
    expect(askNoor.isError).not.toBe(true);
    const reqId = str(structuredOf(askNoor).request_id);
    expect(structuredOf(askNoor)).toMatchObject({ status: 'waiting' });
    expect(reqId).toBeTruthy();

    // Noor opens the request in real Chromium, opens Includes, unticks location, and clicks Approve!
    await gotoHydrated(noor.page, `${target.baseUrl}/app/requests/${reqId}`);
    await noor.page.locator('[data-includes]').click();
    const locationBox = noor.page.locator('input[name="fields"][value*="location"]');
    await locationBox.waitFor();
    await locationBox.uncheck();
    await noor.page.keyboard.press('Escape');
    await noor.page.getByRole('button', { name: 'Approve' }).click();
    await noor.page.waitForURL((url) => !url.pathname.includes(`/requests/${reqId}`), {
      timeout: 15_000,
    });

    // Kai's assistant asks again and gets Noor's event WITHOUT location!
    const noorEvents = await kaiAssistant.client.callTool({
      name: 'read_calendar',
      arguments: {
        target: people.noor.handle,
        from: isoOffset(1, 0, 0),
        to: isoOffset(4, 0, 0),
        show_titles: true,
      },
    });
    expect(noorEvents.isError).not.toBe(true);
    const studio = recordsOf(noorEvents).find((e) => e.title === 'E2E Noor Design Critique');
    expect(studio).toBeTruthy();
    expect(studio?.location).toBeUndefined();

    // 6b. Noor's assistant asks for Kai's calendar -> Kai opens it in Chromium and clicks Refuse!
    const kaiAskArgs = {
      target: people.kai.handle,
      from: isoOffset(0, 0, 0),
      to: isoOffset(4, 0, 0),
      show_titles: true,
    };
    const askKai = await noorAssistant.client.callTool({
      name: 'read_calendar',
      arguments: kaiAskArgs,
    });
    const kaiReqId = str(structuredOf(askKai).request_id);
    expect(structuredOf(askKai)).toMatchObject({ status: 'waiting' });

    await gotoHydrated(kai.page, `${target.baseUrl}/app/requests/${kaiReqId}`);
    await kai.page.getByRole('button', { name: 'Refuse' }).click();
    await kai.page.waitForURL((url) => !url.pathname.includes(`/requests/${kaiReqId}`), {
      timeout: 15_000,
    });

    const afterDecline = await noorAssistant.client.callTool({
      name: 'read_calendar',
      arguments: { ...kaiAskArgs, request_id: kaiReqId },
    });
    expect(structuredOf(afterDecline)).toMatchObject({ status: 'declined' });

    // 6c. Noor ends Kai's calendar permission through the real web app -> next read waits again.
    await gotoHydrated(noor.page, `${target.baseUrl}/app/you-share/permissions/${reqId}`);
    await noor.page.getByRole('button', { name: 'End access' }).click();
    await noor.page.getByRole('dialog').getByRole('button', { name: 'End access' }).click();
    await noor.page.waitForURL((url) => !url.pathname.includes(`/permissions/${reqId}`), {
      timeout: 15_000,
    });

    const afterRevoke = await kaiAssistant.client.callTool({
      name: 'read_calendar',
      arguments: {
        target: people.noor.handle,
        from: isoOffset(1, 0, 0),
        to: isoOffset(4, 0, 0),
        show_titles: true,
      },
    });
    expect(structuredOf(afterRevoke)).toMatchObject({ status: 'waiting' });

    // 6d. Activity page renders in Chromium with zero JS page errors.
    await gotoHydrated(noor.page, `${target.baseUrl}/app/activity`);
    expect(await noor.page.textContent('body')).toContain('Activity');
    expect(noor.errors).toEqual([]);
    expect(kai.errors).toEqual([]);
  });

  test('7. custom connectors end-to-end against @embassys/mock-echo', async (ctx) => {
    if (!target.mocksWired) {
      ctx.skip();
      return;
    }

    expect(
      (await kai.api('/v1/admin/custom-connectors', { method: 'POST', json: { mode: 'on' } }))
        .status,
    ).toBe(200);

    const customId = `@${people.kai.handle}/echo`;
    const customAction = `${customId}.echo_name`;
    const echoDocument = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Echo', version: '1' },
      servers: [{ url: 'https://postman-echo.com' }],
      paths: {
        '/get': {
          get: {
            operationId: 'echo',
            parameters: [
              { name: 'name', in: 'query', schema: { type: 'string' } },
              { name: 'who', in: 'query', schema: { type: 'string' } },
            ],
          },
        },
      },
    });
    const pin = await sha256(new TextEncoder().encode(echoDocument));
    const file = `
manifest: embassy.connector/1
name: '${customId}'
version: 1.0.0
title: Echo
apis:
  echo: { openapi: echo.json, sha256: ${pin}, operations: [echo] }
auth:
  type: api_key
  label: Echo key
  send: { in: header, name: X-Api-Key, value: key }
  identify:
    call: echo.echo
    with: { who: "'e2e-account'" }
    subject: response.args.who
    label: "'Echo E2E account'"
tools:
  - name: echo_name
    title: Echo a name
    description: Sends a name to the echo service and returns it.
    effect: read
    call: echo.echo
    input:
      name: { type: string, maxLength: 64, description: The name to send }
    with: { name: input.name }
    items: '[response]'
    output:
      record:
        id: { type: string, maxLength: 64 }
        key_sent: { type: boolean }
      map:
        id: item.args.name
        key_sent: "'x-api-key' in item.headers"
    release: ['true']
`;

    const published = await kai.api('/v1/dev/connectors', {
      method: 'POST',
      json: { file, documents: { echo: { text: echoDocument } } },
    });
    expect(published.ok).toBe(true);

    const connected = await kai.api('/v1/connections/key', {
      method: 'POST',
      json: { connector: customId, key: 'e2e-echo-key-123' },
    });
    expect(connected.ok).toBe(true);
    await allowReads(kai);

    const found = await kaiAssistant.client.callTool({
      name: 'find_actions',
      arguments: { query: 'echo name' },
    });
    expect(found.isError).not.toBe(true);
    const actions = (structuredOf(found).actions ?? []) as {
      action: string;
      connect_needed: boolean;
    }[];
    expect(actions.find((a) => a.action === customAction)).toMatchObject({
      action: customAction,
      connect_needed: false,
    });

    const got = await kaiAssistant.client.callTool({
      name: 'get_action',
      arguments: { action: customAction },
    });
    expect(got.isError).not.toBe(true);
    expect(structuredOf(got)).toMatchObject({ version: '1.0.0' });

    const ran = await kaiAssistant.client.callTool({
      name: 'run_action',
      arguments: { action: customAction, version: '1.0.0', input: { name: 'embassy-e2e' } },
    });
    expect(ran.isError).not.toBe(true);
    expect(recordsOf(ran)[0]).toMatchObject({ id: 'embassy-e2e', key_sent: true });
  });
});

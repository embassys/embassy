/**
 * Auto (D264), through the whole server: off until the admin turns it on;
 * then an email or calendar tool can be set to Auto, the person's own
 * agent's low-risk calls run at once and Activity says the server approved
 * them, with a way back to Ask each time; what Jev does not clear waits,
 * and its review says why. Gmail, Google Calendar and Jev are fakes that
 * record what they were asked.
 */
import { SCOPES as GOOGLE_SCOPES } from '@embassys/connector-google';
import { AUTO_NOTES, Keyring } from '@embassys/core';
import { people } from '@embassys/people';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { JEV_MODEL } from '../src/jev.ts';
import { assistantToken, Browser, SECRET, setUp, toolCall } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const JEV = 'https://jev.example/v1/systemone';
const DAY_MS = 24 * 60 * 60 * 1000;
/** When Kai wrote, and Ada before that: fixed, so a record read again is the one listed. */
const KAI_WROTE = String(Date.now() - 2 * DAY_MS);
const ADA_WROTE = String(Date.now() - 3 * DAY_MS);

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let mine: string;
/** The owner's connections by slug, as `/v1/connections` names them. */
const product: Record<string, string> = {};

/** What Gmail was asked to find and to send, and what Jev was asked. */
const asked = {
  gmail: [] as string[],
  sent: 0,
  jev: [] as { auth: string; body: Record<string, unknown> }[],
};
/** What Jev answers next. */
let jevAnswer: Record<string, unknown>;
const CLEAR = {
  fits: { type: 'noul', noul: 0.98 },
  sensitive: { type: 'noul', noul: 0.01 },
  injected: { type: 'noul', noul: 0.01 },
  risk: { type: 'choice', choice: 'low', confidence: 0.95, probabilities: {} },
};

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.url === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (request.url === JEV) {
    asked.jev.push({
      auth: request.headers.get('authorization') ?? '',
      body: (await request.json()) as Record<string, unknown>,
    });
    return Response.json({
      model: JEV_MODEL,
      answers: jevAnswer,
      usage: { input_tokens: 300, output_tokens: 8 },
    });
  }
  if (url.hostname === 'gmail.googleapis.com') {
    if (url.pathname.endsWith('/messages/send')) {
      asked.sent += 1;
      return Response.json({ id: `sent-${asked.sent}`, threadId: 't9' });
    }
    if (url.pathname.endsWith('/messages')) {
      const q = url.searchParams.get('q') ?? '';
      asked.gmail.push(q);
      // Only Kai has written, two days ago (m1), and Ada wrote to Kai (m2).
      if (q.includes(`from:"${people.ada.email}"`))
        return Response.json(q.includes(people.kai.email) ? { messages: [{ id: 'm2' }] } : {});
      return Response.json(q.includes(people.kai.email) ? { messages: [{ id: 'm1' }] } : {});
    }
    if (url.pathname.endsWith('/messages/m2'))
      return Response.json({
        id: 'm2',
        threadId: 't1',
        snippet: 'Here it is',
        internalDate: ADA_WROTE,
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: people.ada.email },
            { name: 'To', value: people.kai.email },
            { name: 'Subject', value: 'Report draft' },
          ],
          body: { data: btoa('Here it is.') },
        },
      });
    if (url.pathname.endsWith('/attachments/a-1'))
      return Response.json({ size: 6, data: btoa('report') });
    if (url.pathname.endsWith('/messages/m1'))
      return Response.json({
        id: 'm1',
        threadId: 't1',
        snippet: 'The report',
        internalDate: KAI_WROTE,
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: people.kai.email },
            { name: 'To', value: people.ada.email },
            { name: 'Subject', value: 'Report' },
          ],
          parts: [
            { mimeType: 'text/plain', body: { data: btoa('The report.') } },
            {
              mimeType: 'application/pdf',
              filename: 'report.pdf',
              body: { attachmentId: 'a-1', size: 6 },
            },
          ],
        },
      });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/calendarList'))
    return Response.json(
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      { status: 403 },
    );
  if (url.hostname === 'www.googleapis.com' && url.pathname.includes('/calendar/v3/'))
    return Response.json({ items: [] });
  return new Response('unexpected', { status: 599 });
}

async function body<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

const put = (path: string, json: unknown) =>
  owner.request(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(json),
  });

type ToolOut = { id: string; state: string; choices: string[] };
/** One connection's tools, as the apps list them. */
async function tools(slug: string): Promise<ToolOut[]> {
  const listed = await body<{ id: string; tools: ToolOut[] }[]>(
    await owner.request('/v1/connections'),
  );
  return listed.find((c) => c.id === product[slug])!.tools;
}
const tool = async (slug: string, id: string) => (await tools(slug)).find((t) => t.id === id)!;
/** Sets one tool for all the owner's agents. */
const setTool = (slug: string, id: string, state: string | null) =>
  put(`/v1/connections/${product[slug]}/tools/${encodeURIComponent(id)}`, { state });

beforeAll(async () => {
  harness = await testStorage();
  const embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: (input) => outbound(input as Request) },
    timing: { requestWaitMs: 0 },
    jev: { apiKey: 'jev-test-key', url: JEV },
  });
  app = embassy.app;
  await setUp(owner);
  const ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  expect(
    (
      await owner.json('/v1/admin/connectors/google', {
        clientId: 'test.apps.googleusercontent.com',
        clientSecret: 'google-secret',
      })
    ).status,
  ).toBe(200);
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  await harness.storage.system.connections.save({
    ownerId: idOf('user', ownerId),
    connector: 'google',
    subject: 'google-1',
    label: people.ada.email,
    scopes: GOOGLE_SCOPES,
    accessToken: await vault.seal('access-token', `access:${ownerId}:google:google-1`),
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  for (const c of await body<{ id: string; connector_slug: string }[]>(
    await owner.request('/v1/connections'),
  ))
    product[c.connector_slug] = c.id;
  mine = await assistantToken(() => app, owner, CLIENT, CALLBACK);
  jevAnswer = CLEAR;
});
afterAll(() => harness.close());

describe('off until the admin turns it on', () => {
  test('no tool offers Auto, and none can be set to it', async () => {
    expect(await body(await owner.request('/v1/admin'))).toMatchObject({ autoApproval: false });
    expect(await body(await owner.request('/app/api/setup'))).toMatchObject({
      auto_approval: false,
    });
    expect((await tool('google_gmail', 'email.search')).choices).toEqual([
      'allowed',
      'ask',
      'blocked',
    ]);
    expect(await body(await setTool('google_gmail', 'email.search', 'auto'), 422)).toMatchObject({
      reason: 'auto_unavailable',
    });
  });

  test('turned on, email and calendar tools offer it and others do not', async () => {
    await body(await owner.json('/v1/admin/auto-approval/on', {}));
    expect(await body(await owner.request('/v1/admin'))).toMatchObject({ autoApproval: true });
    expect(await body(await owner.request('/app/api/setup'))).toMatchObject({
      auto_approval: true,
    });
    for (const [slug, id] of [
      ['google_gmail', 'email.search'],
      ['google_gmail', 'email.send'],
      ['google_calendar', 'calendar.events'],
      ['google_calendar', 'calendar.update'],
    ] as const)
      expect((await tool(slug, id)).choices).toEqual(['allowed', 'auto', 'ask', 'blocked']);
    const docs = (await tools('google_docs'))[0]!;
    expect(docs.choices).toEqual(['allowed', 'ask', 'blocked']);
    expect(await body(await setTool('google_docs', docs.id, 'auto'), 422)).toMatchObject({
      reason: 'auto_unavailable',
    });
  });
});

describe('your own agent, on Auto', () => {
  test('busy times run at once, and Activity says the server approved them', async () => {
    expect(
      (await body(await setTool('google_calendar', 'calendar.events', 'auto'))).tools,
    ).toContainEqual(expect.objectContaining({ id: 'calendar.events', state: 'auto' }));
    const read = await toolCall(() => app, mine, 'read_calendar', { show_titles: false });
    expect(read).toMatchObject({ status: 'succeeded' });
    const [use] = await body<Record<string, unknown>[]>(
      await owner.request('/v1/access-log?role=owner'),
    );
    expect(use).toMatchObject({
      outcome: 'ok',
      connection_id: product.google_calendar,
      credential_id: expect.any(String),
      auto_approval: { tool_id: 'calendar.events', tool: 'See busy times', note: AUTO_NOTES.busy },
    });
    expect(asked.jev).toEqual([]);
  });

  test('a search of a sender who wrote before runs at once; asking each time again holds it', async () => {
    await body(await setTool('google_gmail', 'email.search', 'auto'));
    const search = { query_search: `from:${people.kai.email}`, purpose: 'Find mail from Kai' };
    const read = await toolCall(() => app, mine, 'read_email', search);
    expect(read).toMatchObject({ status: 'succeeded' });
    // Its attachment is a file Auto never approves: it waits for the person.
    const file = await toolCall(() => app, mine, 'get_attachment_download', {
      execution_id: read.execution_id as string,
      record_index: 0,
      attachment_index: 0,
    });
    expect(file).toMatchObject({ status: 'pending_review' });
    expect(file).not.toHaveProperty('download_url');
    // Held from that read, for the reason it was made.
    const waiting = await body<Record<string, unknown>[]>(await owner.request('/v1/reviews'));
    expect(waiting.find((r) => r.review_id === file.review_id)).toMatchObject({
      purpose: 'Find mail from Kai',
    });
    // The server looked in the mailbox for an email the person sent Kai, at least a day old.
    expect(
      asked.gmail.some(
        (q) =>
          q.includes(`from:"${people.ada.email}"`) &&
          q.includes(people.kai.email) &&
          q.includes('before:'),
      ),
    ).toBe(true);
    const uses = await body<Record<string, unknown>[]>(
      await owner.request('/v1/access-log?role=owner'),
    );
    // The read is Auto's; no file is.
    expect(uses.filter((u) => u.action === 'download' && u.auto_approval)).toEqual([]);
    const use = uses.find(
      (u) => (u.auto_approval as { tool_id?: string } | null)?.tool_id === 'email.search',
    );
    const auto = use!.auto_approval as { tool_id: string; tool: string; note: string };
    expect(auto).toEqual({
      tool_id: 'email.search',
      tool: 'Read emails',
      note: AUTO_NOTES.emailed,
    });
    expect(asked.jev).toEqual([]);
    // Don't auto-approve this again: this agent asks each time from now on.
    const stopped = await body(
      await put(
        `/v1/credentials/${String(use!.credential_id)}/tools/${String(use!.connection_id)}/${encodeURIComponent(auto.tool_id)}`,
        { state: 'ask' },
      ),
    );
    expect(
      (stopped.tools as Record<string, unknown>[]).find((t) => t.id === 'email.search'),
    ).toMatchObject({
      state: 'ask',
      default_state: 'auto',
      override: true,
    });
    const searched = asked.gmail.length;
    const held = await toolCall(() => app, mine, 'read_email', {
      query_search: `from:${people.kai.email} AND subject:report`,
      purpose: "Find Kai's report",
    });
    // Asked of the person before anything is read (D267): Gmail is not searched.
    expect(held).toMatchObject({ status: 'waiting', approve_url: expect.any(String) });
    expect(asked.gmail).toHaveLength(searched);
    // The request shows this read's reason, not the first one's under the same access, and why it asks.
    const requests = await body<Record<string, unknown>[]>(
      await owner.request('/v1/requests?role=owner&status=pending'),
    );
    expect(requests.find((r) => r.id === held.request_id)).toMatchObject({
      purpose: "Find Kai's report",
      each_time: true,
      owner_chooses_expiry: false,
      asked_because: { tool_id: 'email.search', tool: 'Read emails' },
    });
    // Approved, whatever end is chosen, it runs that read: Gmail is searched only now.
    expect(
      (
        await owner.json(`/v1/requests/${String(held.request_id)}/approve`, {
          connection_ids: [product.google_gmail],
          guardrails: { before_release: true },
          expiry: { mode: 'forever' },
        })
      ).status,
    ).toBeLessThan(300);
    expect(asked.gmail).toHaveLength(searched);
    const ran = await toolCall(() => app, mine, 'read_email', {
      query_search: `from:${people.kai.email} AND subject:report`,
      purpose: "Find Kai's report",
    });
    expect(ran).toMatchObject({ status: 'succeeded' });
    expect(asked.gmail.length).toBeGreaterThan(searched);
    // Nothing of it waits for a check after it ran: only the attachment asked for above does.
    const checks = await body<Record<string, unknown>[]>(await owner.request('/v1/reviews'));
    expect(checks.filter((r) => r.effect === 'read').map((r) => r.review_id)).toEqual([
      file.review_id,
    ]);
  });

  test('a send Jev clears runs, and Jev read the call, its reason and the facts', async () => {
    await body(await setTool('google_gmail', 'email.send', 'auto'));
    const sent = await toolCall(() => app, mine, 'send_email', {
      to: people.kai.email,
      subject: 'Re: Report',
      body: 'Thanks, looks good.',
      purpose: 'Thank Kai for the report, as the user asked',
    });
    expect(sent).toMatchObject({ status: 'succeeded' });
    // The person wrote to Kai before: the server looked for their own email to Kai.
    expect(
      asked.gmail.some(
        (q) => q.includes(`from:"${people.ada.email}"`) && q.includes(`to:"${people.kai.email}"`),
      ),
    ).toBe(true);
    expect(asked.sent).toBe(1);
    const call = asked.jev.at(-1)!;
    expect(call.auth).toBe('Bearer jev-test-key');
    expect(call.body).toMatchObject({
      model: JEV_MODEL,
      state: {
        tool: 'Send email',
        inputs: { to: people.kai.email, subject: 'Re: Report', body: 'Thanks, looks good.' },
        reason: 'Thank Kai for the report, as the user asked',
        facts: { 'the person wrote to the recipient before': true },
      },
    });
    expect(Object.keys(call.body.questions as object).sort()).toEqual([
      'fits',
      'injected',
      'risk',
      'sensitive',
    ]);
    const [use] = await body<Record<string, unknown>[]>(
      await owner.request('/v1/access-log?role=owner'),
    );
    expect(use).toMatchObject({
      auto_approval: { tool_id: 'email.send', note: AUTO_NOTES.judged },
    });
  });

  test('what Jev does not clear waits for you, and the review says why', async () => {
    jevAnswer = { ...CLEAR, sensitive: { type: 'noul', noul: 0.7 } };
    const held = await toolCall(() => app, mine, 'send_email', {
      to: people.kai.email,
      subject: 'Invoice',
      body: 'Here is everything.',
      purpose: 'Reply to Kai',
    });
    expect(held).toMatchObject({ status: 'pending_review', checked_by: 'you' });
    expect(asked.sent).toBe(1);
    const reviews = await body<Record<string, unknown>[]>(await owner.request('/v1/reviews'));
    expect(reviews.find((r) => r.review_id === held.review_id)).toMatchObject({
      // This send's reason, not the first send's under the same access.
      purpose: 'Reply to Kai',
      asked_because: { tool_id: 'email.send', note: AUTO_NOTES.sensitive },
    });
    // A new recipient asks before Jev is asked at all.
    const before = asked.jev.length;
    expect(
      await toolCall(() => app, mine, 'send_email', {
        to: people.max.email,
        subject: 'Hello',
        body: 'Hi',
        purpose: 'Say hello',
      }),
    ).toMatchObject({ status: 'pending_review' });
    expect(asked.jev).toHaveLength(before);
    jevAnswer = CLEAR;
  });
});

describe('turned off again', () => {
  test('a tool set to Auto shows and works as Ask each time', async () => {
    await body(await owner.json('/v1/admin/auto-approval/off', {}));
    expect(await tool('google_calendar', 'calendar.events')).toMatchObject({
      state: 'ask',
      choices: ['allowed', 'ask', 'blocked'],
    });
    expect(
      await toolCall(() => app, mine, 'read_calendar', {
        show_titles: false,
        from: new Date(Date.now() + DAY_MS).toISOString(),
      }),
    ).toMatchObject({
      // Asked of the person before anything is read (D267).
      status: 'waiting',
    });
  });
});

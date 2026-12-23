/**
 * The client API the Embassys apps call (D28, docs/compatibility.md): every
 * operation in `contracts/openapi.json` is classified in `contracts/embassy.json`,
 * and each one this server serves answers in the contract's schema, with the
 * keys of the contract's example.
 */
import { idOf, type Id } from '@embassys/storage';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { Keyring, tokenContext } from '@embassys/core';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import embassyJson from '../../../contracts/embassy.json' with { type: 'json' };
import accessLogOwner from '../../../contracts/examples/access-log-owner.json' with { type: 'json' };
import accessOwner from '../../../contracts/examples/access-owner.json' with { type: 'json' };
import accessRequester from '../../../contracts/examples/access-requester.json' with { type: 'json' };
import approveEmail from '../../../contracts/examples/approve-email.json' with { type: 'json' };
import catalogJson from '../../../contracts/catalog/catalog.json' with { type: 'json' };
import catalogTemplates from '../../../contracts/catalog/templates.json' with { type: 'json' };
import connectionsExample from '../../../contracts/examples/connections.json' with { type: 'json' };
import me from '../../../contracts/examples/me.json' with { type: 'json' };
import requestEmail from '../../../contracts/examples/request-email.json' with { type: 'json' };
import setupExample from '../../../contracts/examples/setup.json' with { type: 'json' };
import templateLocation from '../../../contracts/examples/template-location.json' with { type: 'json' };
import openapiJson from '../../../contracts/openapi.json' with { type: 'json' };
import { allowReads, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

interface OpenApi {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  components: { schemas: Record<string, unknown> };
}
const openapi = openapiJson as unknown as OpenApi;
const embassy = embassyJson as { operations: Record<string, string> };
/** The contract's examples of the responses served here (`contracts/examples`). */
const EXAMPLES: Record<string, object> = {
  me,
  'access-log': accessLogOwner[0]!,
  request: requestEmail,
  grant: approveEmail,
  'access-owner': accessOwner,
  'access-owner-item': accessOwner.grants[0]!,
  'access-requester-item': accessRequester.grants[0]!,
  connection: connectionsExample[0]!,
  connector: setupExample.catalog[0]!,
  template: templateLocation,
};

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const operations = Object.entries(openapi.paths).flatMap(([path, item]) =>
  METHODS.filter((method) => method in item).map((method) => `${method.toUpperCase()} ${path}`),
);

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
ajv.addSchema({ $id: 'contract', components: openapi.components });

/**
 * Embassy's own fields beside Envoy's, which Envoy's contract does not have:
 * a waiting request's invited owner (D129), who makes the asking assistant (D142),
 * which agent an
 * assistant is across its registrations (D239), whether it takes
 * questions from other agents (D259) and the uses the server approved itself (D264).
 */
const EMBASSY_FIELDS = [
  'owner_status',
  'agent_maker',
  'tools',
  'first_write',
  'agent_id',
  'search_window',
  'outside_search_window',
  'asked_dates',
  'takes_questions',
  'asked_because',
  'auto_approval',
];

/** A body without Embassy's own fields, at any depth. */
function envoyShape(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(envoyShape);
  if (!body || typeof body !== 'object') return body;
  return Object.fromEntries(
    Object.entries(body)
      .filter(([key]) => !EMBASSY_FIELDS.includes(key))
      .map(([key, value]) => [key, envoyShape(value)]),
  );
}

/** Checks a body, without Embassy's own fields, against the schema of an operation's success response. */
function expectContract(operation: string, status: number, body: unknown) {
  const [method, path] = operation.split(' ') as [string, string];
  const response = openapi.paths[path]?.[method.toLowerCase()]?.responses[String(status)] as
    | { content?: Record<string, { schema: { $ref?: string } }> }
    | undefined;
  const schema = response?.content?.['application/json']?.schema;
  expect(schema, `${operation} ${status} is in the contract`).toBeDefined();
  // The operation's schema refers to the contract's components by `#/components/…`.
  const validate = ajv.compile(
    JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"contract#/components/')),
  );
  expect(validate(envoyShape(body)), JSON.stringify(validate.errors)).toBe(true);
}

/** The top-level keys of the contract's example for this response. */
function exampleKeys(name: string): string[] {
  return Object.keys(EXAMPLES[name]!).sort();
}

describe('classification', () => {
  test('every operation in the contract has a status here, and nothing else does', () => {
    expect(Object.keys(embassy.operations).sort()).toEqual([...operations].sort());
    for (const [operation, status] of Object.entries(embassy.operations))
      expect(status, operation).toMatch(
        /^(served|planned: .+|dropped: .+|hosted: .+|deferred: .+|undecided: .+)$/,
      );
  });

  test('each operation served here has a contract case below', () => {
    const served = Object.entries(embassy.operations)
      .filter(([, status]) => status === 'served')
      .map(([operation]) => operation);
    expect(served.sort()).toEqual(Object.keys(CASES).sort());
  });
});

/** Google, as far as connecting an account goes: everyone who connects is new@gmail.com. */
async function fakeGoogle(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: 'ya29.new',
      refresh_token: '1//new',
      expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/documents',
    });
  if (url.hostname === 'openidconnect.googleapis.com')
    return Response.json({ sub: 'g-new', email: 'new@gmail.com' });
  // The owner's calendar, as a share link reads it.
  if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/events'))
    return Response.json({
      items: [
        {
          id: 'e1',
          summary: 'Dentist',
          description: 'Bring the forms',
          start: { dateTime: '2030-01-02T09:00:00Z' },
          end: { dateTime: '2030-01-02T10:00:00Z' },
        },
      ],
    });
  return new Response('unexpected', { status: 599 });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
/** Another person on the server, who asks for the owner's calendar. */
const member = new Browser(() => app);
let ownerId: Id<'user'>;
let memberId: Id<'user'>;
let accountId: Id<'connection'>;
/** The owner's account's calendar, as the Embassys apps name it. */
let calendarId: string;

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: fakeGoogle,
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      // Each phone's browser signs in from an address of its own, under the sign-in limit.
      clientIp: (request) => request.headers.get('x-test-ip') ?? 'unknown',
    },
  }));
  await setUp(owner);
  const google = await owner.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(google.status).toBe(200);
  const invite = await owner.json('/v1/admin/invites', {
    email: 'max@example.com',
    role: 'member',
  });
  const link = await linkOf(invite);
  const accepted = await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect(accepted.status).toBe(200);
  expect((await member.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  ownerId = idOf('user', ((await (await owner.request('/v1/me')).json()) as { id: string }).id);
  memberId = idOf('user', ((await (await member.request('/v1/me')).json()) as { id: string }).id);
  // Sealed as the server seals it, so the owner's calendar can be read (a share link).
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  const account = await harness.storage.system.connections.save({
    ownerId,
    connector: 'google',
    subject: 'g-1',
    label: 'owner@gmail.com',
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    accessToken: await vault.seal(
      'ya29.owner',
      tokenContext({ ownerId, connector: 'google', subject: 'g-1' }, 'access'),
    ),
    refreshToken: null,
    expiresAt: null,
  });
  accountId = account.id;
  calendarId = (await productsOf('owner@gmail.com')).google_calendar!;
});
afterAll(() => harness.close());

/** A new request from the member (or the owner's own) for the owner's calendar, as an assistant would ask. */
async function ask(holderId: string = memberId): Promise<string> {
  const { permission } = await harness.storage.system.permissions.request(
    {
      ownerId,
      holderId: idOf('user', holderId),
      capability: 'calendar.events',
      terms: { scope: { from: null, to: null, titles: true } },
      termsKey: crypto.randomUUID(),
      purpose: 'Find a time for lunch',
      requestedBy: null,
      requestExpiresAt: new Date(Date.now() + 86_400_000),
      askedUntil: null,
    },
    new Date(),
  );
  return permission.id;
}

/** The owner's share link over a day of their calendar, and its token. */
async function shareLink(over: Record<string, unknown> = {}) {
  const created = await body(
    await owner.json('/v1/share-links', {
      template: 'calendar.read@1',
      connection_id: calendarId,
      params: {
        window: { start: '2030-01-02T00:00:00Z', end: '2030-01-03T00:00:00Z' },
        show_titles: true,
      },
      bindings: CALENDAR,
      expires_in_hours: 24,
      max_uses: 3,
      returned_fields: ['id', 'title', 'time', 'status'],
      label: 'For the plumber',
      ...over,
    }),
    201,
  );
  return created as { token: string; link: Record<string, unknown> & { id: string } };
}

/** A request the owner approved: the member's, or their own agents'. */
async function granted(holderId: string = memberId): Promise<string> {
  const id = await ask(holderId);
  const approved = await owner.json(`/v1/requests/${id}/approve`, {
    guardrails: { before_release: false },
    bindings: CALENDAR,
    connection_ids: [accountId],
  });
  expect(approved.status).toBe(201);
  return id;
}

/**
 * A write the member's assistant asked under a live permission, held for the
 * owner to confirm, as the MCP server holds one: its input sealed by the
 * server's own key.
 */
async function heldWrite(
  options: {
    holderCheck?: boolean;
    requestedBy?: string | null;
    /** The accounts its permission covers; the owner's first when left out. */
    connectionIds?: Id<'connection'>[];
    /** The account the assistant named; none when left out. */
    account?: string;
    /** Held with a request that still waits, the first write approving runs. */
    pending?: boolean;
    purpose?: string;
    /** The owner's own agent writing to their own calendar. */
    own?: boolean;
  } = {},
): Promise<string> {
  const now = new Date();
  const holderId = options.own ? ownerId : memberId;
  const { permission } = await harness.storage.system.permissions.request(
    {
      ownerId,
      holderId,
      capability: 'calendar.write',
      terms: { scope: { from: null, to: null } },
      termsKey: crypto.randomUUID(),
      purpose: options.purpose ?? 'Book lunch',
      requestedBy: null,
      requestExpiresAt: new Date(now.getTime() + 86_400_000),
      askedUntil: null,
    },
    now,
  );
  if (!options.pending)
    await harness.storage.system.permissions.approve(
      permission.id,
      ownerId,
      { once: false, validUntil: null, connectionIds: options.connectionIds ?? [accountId] },
      now,
    );
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  const key = crypto.randomUUID();
  const input = { title: 'Lunch', from: '2030-01-02T12:00:00Z', to: '2030-01-02T13:00:00Z' };
  const { action } = await harness.storage.system.actions.hold(
    {
      permissionId: permission.id,
      ownerId,
      holderId,
      capability: 'calendar.write',
      key,
      sealed: await vault.seal(
        JSON.stringify({ input, account: options.account ?? null }),
        `action:${permission.id}:${key}:input`,
      ),
      requestedBy: options.requestedBy ?? null,
      reviewExpiresAt: new Date(now.getTime() + 86_400_000),
      holderCheck: options.holderCheck ?? false,
    },
    now,
  );
  return action.id;
}

/**
 * One of the member's assistants, let in as OAuth consent gives it, and its
 * credential id; each a different agent, by its own `software_id` (D239).
 */
async function assistant(
  name = 'Claude',
  as: { userId: string; browser: Browser } = { userId: memberId, browser: member },
): Promise<{ clientId: string; credentialId: string }> {
  const clientId = crypto.randomUUID();
  const now = new Date();
  await harness.db.insert(schema.oauthClient).values({
    id: crypto.randomUUID(),
    clientId,
    name,
    softwareId: clientId,
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(schema.oauthConsent).values({
    id: crypto.randomUUID(),
    clientId,
    userId: as.userId,
    scopes: ['openid'],
    createdAt: now,
    updatedAt: now,
  });
  const list = (await (await as.browser.request('/v1/credentials')).json()) as {
    id: string;
    client_id: string;
  }[];
  return { clientId, credentialId: list.find((c) => c.client_id === clientId)!.id };
}

/** A JSON `PUT`, as the owner unless another browser is given. */
function put(path: string, json: unknown, browser = owner): Promise<Response> {
  return browser.request(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(json),
  });
}

/** A JSON `PATCH`, as the owner unless another browser is given. */
function patch(path: string, json: unknown, browser = owner): Promise<Response> {
  return browser.request(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(json),
  });
}

/** The connections the Embassys apps show for one of the owner's accounts, by connector. */
async function productsOf(label: string): Promise<Record<string, string>> {
  const list = (await (await owner.request('/v1/connections')).json()) as {
    id: string;
    connector_slug: string;
    external_account_label: string;
  }[];
  return Object.fromEntries(
    list.filter((c) => c.external_account_label === label).map((c) => [c.connector_slug, c.id]),
  );
}

/** Another Google account of the owner's, for cases that disconnect or remove one. */
async function spare(): Promise<{ label: string; ids: Record<string, string> }> {
  const subject = crypto.randomUUID();
  const label = `${subject.slice(0, 8)}@gmail.com`;
  await harness.storage.system.connections.save({
    ownerId,
    connector: 'google',
    subject,
    label,
    scopes: [],
    accessToken: 'sealed',
    refreshToken: null,
    expiresAt: null,
  });
  return { label, ids: await productsOf(label) };
}

async function body(response: Response, status: number): Promise<Record<string, unknown>> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as Record<string, unknown>;
}

/** A body's fields as Envoy's example has them, without Embassy's own. */
const keys = (value: unknown) => Object.keys(envoyShape(value) as object).sort();

/** The owner's choice of calendar, which approving a calendar permission needs (the client API's `bindings`). */
const CALENDAR = { calendars: ['primary'] };

/** A phone app: no cookies, its session in `X-Envoy-Mobile-Session` (docs/compatibility.md). */
function phone(token: string | null, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set('x-envoy-mobile-session', token);
  if (init.body) headers.set('content-type', 'application/json');
  return Promise.resolve(app.request(`${BASE}${path}`, { ...init, headers, redirect: 'manual' }));
}

/** The query of a link back into a phone app, after checking where it leads. */
function appLink(response: Response, callback: string): URLSearchParams {
  expect(response.status).toBe(303);
  const location = response.headers.get('location')!;
  expect(location.startsWith(`${callback}?`), location).toBe(true);
  return new URLSearchParams(location.slice(callback.length + 1));
}

/** Signs Max in on a phone's browser, which has an address of its own. */
async function maxSignsIn(browser: Browser): Promise<void> {
  const response = await browser.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-ip': crypto.randomUUID() },
    body: JSON.stringify({ email: 'max@example.com', password: 'member-password-1' }),
  });
  expect(response.status).toBe(200);
}

/** Begins a phone sign-in as the Embassys apps do: its PKCE verifier, state and browser link. */
async function phoneStart(platform: 'ios' | 'android' = 'ios') {
  const verifier = randomToken(48);
  const state = randomToken();
  const started = await body(
    await phone(null, '/auth/mobile/start', {
      method: 'POST',
      body: JSON.stringify({ challenge: await codeChallenge(verifier), state, platform }),
    }),
    200,
  );
  expectContract('POST /auth/mobile/start', 200, started);
  return { verifier, state, url: started.authorization_url as string };
}

/** Signs Max in on a phone, through a browser of its own, up to the code the app gets back. */
async function phoneCode(platform: 'ios' | 'android' = 'ios') {
  const { verifier, state, url } = await phoneStart(platform);
  const browser = new Browser(() => app);
  const opened = await browser.request(url);
  expect(opened.status).toBe(302);
  expect(opened.headers.get('location')).toBe('/app/login?next=%2Fapp%2Fmobile%2Freturn');
  await maxSignsIn(browser);
  const back = appLink(
    await browser.request('/app/mobile/return'),
    platform === 'ios' ? 'com.embassys.ios://auth' : 'ai.embassys.envoy://auth',
  );
  expect(back.get('state')).toBe(state);
  // The browser handed over and is signed out.
  expect((await browser.request('/v1/me')).status).toBe(401);
  return { verifier, code: back.get('code')! };
}

/** Max's session token on a phone. */
async function phoneSignIn(): Promise<string> {
  const { verifier, code } = await phoneCode();
  const exchanged = await body(
    await phone(null, '/auth/mobile/exchange', {
      method: 'POST',
      body: JSON.stringify({ code, verifier }),
    }),
    200,
  );
  return exchanged.session_token as string;
}

/** An ask for Max's phone, as a read of their location would make, with a key of its own. */
async function locationAsk(
  install: string,
  connector = 'device-location',
  capability = 'location.read',
  question: Record<string, unknown> = {},
): Promise<string> {
  const row = (await harness.storage.system.connections.list(memberId)).find(
    (c) => c.subject === `install:${install}` && c.connector === connector,
  )!;
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const ask = await harness.storage.system.deviceAsks.add(
    {
      ownerId: memberId,
      connectionId: row.id,
      capability,
      question,
      publicKey: btoa(String.fromCharCode(...raw))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, ''),
      holderId: memberId,
      clientId: 'client',
      permissionId: null,
      expiresAt: new Date(Date.now() + 60_000),
    },
    new Date(),
  );
  return ask.id;
}

/** One case per operation this server serves. */
const CASES: Record<string, () => Promise<void>> = {
  'GET /v1/me': async () => {
    const response = await owner.request('/v1/me');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expectContract('GET /v1/me', 200, body);
    expect(Object.keys(envoyShape(body) as object).sort()).toEqual(exampleKeys('me'));
  },
  'GET /v1/requests': async () => {
    const id = await ask();
    const response = await owner.request('/v1/requests?status=pending');
    const list = (await body(response, 200)) as unknown as Record<string, unknown>[];
    expectContract('GET /v1/requests', 200, list);
    expect(list.map((r) => r.id)).toContain(id);
    expect(keys(list[0])).toEqual(exampleKeys('request'));
    expect(response.headers.get('x-total-count')).toBe(String(list.length));
    const theirs = (await body(
      await member.request('/v1/requests?role=requester'),
      200,
    )) as unknown as Record<string, unknown>[];
    expect(theirs.map((r) => r.id)).toContain(id);
  },
  'GET /v1/requests/{request_id}': async () => {
    const id = await ask();
    const request = await body(await owner.request(`/v1/requests/${id}`), 200);
    expectContract('GET /v1/requests/{request_id}', 200, request);
    expect(request).toMatchObject({
      id,
      status: 'pending',
      template_ref: 'calendar.read@1',
      template_name: 'Read calendar',
      connector_slug: 'google_calendar',
      connector_display_name: 'Google Calendar',
      owner: { id: ownerId, handle: 'admin' },
      requester: { id: memberId, handle: 'max', display_name: 'Max' },
      scope: { from: null, to: null, show_titles: true },
      owner_chooses_expiry: true,
      grant_id: null,
    });
  },
  'POST /v1/requests/{request_id}/approve': async () => {
    const id = await ask();
    // A read has nothing to run as it is approved (`execute_now`).
    expect(
      await body(
        await owner.json(`/v1/requests/${id}/approve`, {
          guardrails: { before_release: false },
          bindings: CALENDAR,
          connection_ids: [calendarId],
          execute_now: true,
        }),
        422,
      ),
    ).toMatchObject({ reason: 'immediate_action_not_approved' });
    const grant = await body(
      await owner.json(`/v1/requests/${id}/approve`, {
        guardrails: { before_release: false },
        bindings: CALENDAR,
        connection_ids: [calendarId],
        expiry: { mode: 'until', until: '2030-01-01T00:00:00Z' },
        execute_now: false,
        returned_fields: ['id', 'title', 'time', 'status', 'description', 'location'],
        note: null,
      }),
      201,
    );
    expectContract('POST /v1/requests/{request_id}/approve', 201, grant);
    expect(keys(grant)).toEqual(exampleKeys('grant'));
    expect(grant).toMatchObject({
      id,
      status: 'active',
      valid_until: '2030-01-01T00:00:00.000Z',
      connection_id: calendarId,
      accounts: [
        {
          connection_id: calendarId,
          label: 'owner@gmail.com',
          status: 'connected',
          connector_slug: 'google_calendar',
          kind: 'calendar',
        },
      ],
      execution: null,
    });
  },
  'POST /v1/requests/{request_id}/preview': async () => {
    const id = await ask();
    const path = `/v1/requests/${id}/preview?connection_id=${calendarId}`;
    const preview = await body(await owner.json(path, { bindings: CALENDAR }), 200);
    expectContract('POST /v1/requests/{request_id}/preview', 200, preview);
    expect(preview).toHaveProperty('outcome');
    // Only the owner previews, on an account that can answer it.
    expect(await body(await member.json(path, {}), 403)).toMatchObject({ reason: 'not_owner' });
    expect(
      await body(
        await owner.json(`/v1/requests/${id}/preview?connection_id=${crypto.randomUUID()}`, {}),
        404,
      ),
    ).toMatchObject({ reason: 'connector_not_found' });
  },
  'POST /v1/requests/{request_id}/deny': async () => {
    const id = await ask();
    const denied = await body(await owner.json(`/v1/requests/${id}/deny`, { note: null }), 200);
    expectContract('POST /v1/requests/{request_id}/deny', 200, denied);
    expect(denied).toMatchObject({ id, status: 'denied', decision_note: null });
    // The owner's note is kept, and both people see it.
    const noted = await ask();
    const withNote = await body(
      await owner.json(`/v1/requests/${noted}/deny`, { note: 'Not this week' }),
      200,
    );
    expectContract('POST /v1/requests/{request_id}/deny', 200, withNote);
    expect(withNote).toMatchObject({ status: 'denied', decision_note: 'Not this week' });
    expect(await body(await member.request(`/v1/requests/${noted}`), 200)).toMatchObject({
      decision_note: 'Not this week',
    });
    // At most 280 characters, as the contract's `DenyIn`.
    const long = await ask();
    expect((await owner.json(`/v1/requests/${long}/deny`, { note: 'x'.repeat(281) })).status).toBe(
      422,
    );
  },
  'POST /v1/requests/{request_id}/withdraw': async () => {
    const id = await ask();
    const withdrawn = await body(await member.json(`/v1/requests/${id}/withdraw`, {}), 200);
    expectContract('POST /v1/requests/{request_id}/withdraw', 200, withdrawn);
    expect(withdrawn).toMatchObject({ id, status: 'withdrawn' });
  },
  'GET /v1/grants': async () => {
    const id = await granted();
    const list = (await body(await member.request('/v1/grants'), 200)) as unknown as Record<
      string,
      unknown
    >[];
    expectContract('GET /v1/grants', 200, list);
    expect(list.map((g) => g.id)).toContain(id);
    // The holder is not shown which of the owner's accounts it reads.
    expect(list.find((g) => g.id === id)).toMatchObject({ accounts: [], connection_id: null });
    const given = (await body(
      await owner.request('/v1/grants?role=owner&status=active'),
      200,
    )) as unknown as Record<string, unknown>[];
    expect(given.map((g) => g.id)).toContain(id);
  },
  'GET /v1/grants/{grant_id}': async () => {
    const id = await granted();
    const grant = await body(await owner.request(`/v1/grants/${id}`), 200);
    expectContract('GET /v1/grants/{grant_id}', 200, grant);
    expect(keys(grant)).toEqual(exampleKeys('grant'));
  },
  'POST /v1/grants/{grant_id}/revoke': async () => {
    const id = await granted();
    const revoked = await body(await member.json(`/v1/grants/${id}/revoke`, { reason: null }), 200);
    expectContract('POST /v1/grants/{grant_id}/revoke', 200, revoked);
    expect(revoked).toMatchObject({
      id,
      status: 'revoked',
      revoked_by: 'requester',
      revoke_reason: null,
    });
    // Revoking again answers as the first time did.
    expect(await body(await owner.json(`/v1/grants/${id}/revoke`, {}), 200)).toMatchObject({
      status: 'revoked',
    });
    // The reason is kept, and both people see it; a second revoke keeps the first.
    const reasoned = await granted();
    const withReason = await body(
      await owner.json(`/v1/grants/${reasoned}/revoke`, { reason: 'The trip is over' }),
      200,
    );
    expectContract('POST /v1/grants/{grant_id}/revoke', 200, withReason);
    expect(withReason).toMatchObject({ revoked_by: 'owner', revoke_reason: 'The trip is over' });
    await body(await member.json(`/v1/grants/${reasoned}/revoke`, { reason: 'Again' }), 200);
    expect(await body(await member.request(`/v1/grants/${reasoned}`), 200)).toMatchObject({
      revoked_by: 'owner',
      revoke_reason: 'The trip is over',
    });
    // At most 280 characters, as the contract's `RevokeIn`.
    const long = await granted();
    expect(
      (await owner.json(`/v1/grants/${long}/revoke`, { reason: 'x'.repeat(281) })).status,
    ).toBe(422);
  },
  'PATCH /v1/grants/{grant_id}': async () => {
    const id = await granted();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const changed = await body(await patch(`/v1/grants/${id}`, { valid_until: until }), 200);
    expectContract('PATCH /v1/grants/{grant_id}', 200, changed);
    expect(changed).toMatchObject({
      id,
      status: 'active',
      valid_until: until,
      can_change: true,
      // A Google calendar read can be checked first; the owner has not asked to.
      review_available: true,
    });
    // An empty change changes nothing.
    expect(await body(await patch(`/v1/grants/${id}`, {}), 200)).toMatchObject({
      valid_until: until,
    });
    // The owner's check on each result, switched on, once.
    expect(await body(await patch(`/v1/grants/${id}`, { review: true }), 200)).toMatchObject({
      valid_until: until,
      review_available: false,
    });
    // An audit event for each change, newest first, with what was before and
    // after, then the approval that made the grant (D108).
    expect(await harness.storage.system.audit.list({ subjectId: id, limit: 10 })).toMatchObject([
      {
        actorType: 'user',
        action: 'permission.narrowed',
        subjectType: 'permission',
        before: { review: false },
        after: { review: true },
        traceId: expect.any(String),
      },
      {
        actorType: 'user',
        action: 'permission.narrowed',
        subjectType: 'permission',
        before: { valid_until: expect.any(String) },
        after: { valid_until: until },
        traceId: expect.any(String),
      },
      {
        actorType: 'user',
        action: 'permission.approved',
        subjectType: 'permission',
        after: { status: 'approved', extends: null },
      },
    ]);
  },
  'POST /v1/grants/{grant_id}/extend': async () => {
    const id = await granted();
    const held = await body(await member.request(`/v1/grants/${id}`), 200);
    expect(held).toMatchObject({ can_extend: true, extension_request_id: null });
    // Every part of its template is shared when the owner chose no fewer.
    const template = catalogTemplates.find((t) => t.ref === held.template_ref)!;
    expect(held.returned_fields).toEqual(template.returned_fields);
    expect(held.returned_fields).toContain('title');
    const asked = await body(
      await member.json(`/v1/grants/${id}/extend`, { validity_days: 90 }),
      201,
    );
    expectContract('POST /v1/grants/{grant_id}/extend', 201, asked);
    expect(asked).toMatchObject({
      status: 'pending',
      purpose: 'Find a time for lunch',
      requested_validity_days: 90,
      agent_client_id: null,
      extends: {
        grant_id: id,
        valid_until: held.valid_until,
        returned_fields: null,
        connection_ids: null,
        review: null,
      },
    });
    expect(await body(await member.request(`/v1/grants/${id}`), 200)).toMatchObject({
      extension_request_id: asked.id,
    });
    // The owner's request page starts as the permission has it.
    const seen = await body(await owner.request(`/v1/requests/${asked.id as string}`), 200);
    expectContract('GET /v1/requests/{request_id}', 200, seen);
    expect(seen.extends).toEqual({
      grant_id: id,
      valid_until: held.valid_until,
      returned_fields: template.returned_fields,
      connection_ids: [calendarId],
      review: false,
    });
    // Approving it ends the permission it extends.
    await body(
      await owner.json(`/v1/requests/${asked.id as string}/approve`, {
        guardrails: { before_release: false },
        bindings: CALENDAR,
        connection_ids: [calendarId],
      }),
      201,
    );
    expect(await body(await member.request(`/v1/grants/${id}`), 200)).toMatchObject({
      status: 'revoked',
      revoked_by: 'owner',
      can_extend: false,
    });
  },
  'PUT /v1/grants/{grant_id}/accounts': async () => {
    const { ids } = await spare();
    const id = await granted();
    const both = await body(
      await put(`/v1/grants/${id}/accounts`, { connection_ids: [calendarId, ids.google_calendar] }),
      200,
    );
    expectContract('PUT /v1/grants/{grant_id}/accounts', 200, both);
    expect(both).toMatchObject({
      id,
      status: 'active',
      connection_ids: [calendarId, ids.google_calendar],
    });
    // Removing applies at once; the same set again changes nothing.
    for (let i = 0; i < 2; i++)
      expect(
        await body(
          await put(`/v1/grants/${id}/accounts`, { connection_ids: [ids.google_calendar] }),
          200,
        ),
      ).toMatchObject({
        connection_id: ids.google_calendar,
        connection_ids: [ids.google_calendar],
      });
    // An audit event for each change, naming the accounts as the apps do.
    const events = await harness.storage.system.audit.list({
      subjectId: id,
      action: 'permission.accounts_changed',
      limit: 10,
    });
    expect(events.map((e) => [e.before, e.after])).toEqual([
      [
        { connector_ids: [calendarId, ids.google_calendar] },
        { connector_ids: [ids.google_calendar] },
      ],
      [{ connector_ids: [calendarId] }, { connector_ids: [calendarId, ids.google_calendar] }],
    ]);
  },
  'GET /v1/reviews': async () => {
    const id = await heldWrite();
    const response = await owner.request('/v1/reviews');
    const list = (await body(response, 200)) as unknown as Record<string, unknown>[];
    expectContract('GET /v1/reviews', 200, list);
    expect(list).toContainEqual(
      expect.objectContaining({ review_id: id, template: 'calendar.write@1' }),
    );
  },
  'GET /v1/reviews/{review_id}': async () => {
    const id = await heldWrite();
    const review = await body(await owner.request(`/v1/reviews/${id}`), 200);
    expectContract('GET /v1/reviews/{review_id}', 200, review);
    expect(review).toMatchObject({
      review_id: id,
      effect: 'mutation',
      status: 'pending_review',
      content: { title: 'Lunch' },
      connector_slug: 'google_calendar',
    });
  },
  // Opening a held attachment is in the flow test, against a fake Gmail.
  'GET /v1/reviews/{review_id}/attachment': async () => {
    const id = await heldWrite();
    expect(await body(await owner.request(`/v1/reviews/${id}/attachment`), 409)).toMatchObject({
      reason: 'review_unavailable',
    });
    expect(
      await body(await owner.request(`/v1/reviews/${crypto.randomUUID()}/attachment`), 404),
    ).toMatchObject({ reason: 'review_not_found' });
  },
  'POST /v1/reviews/{review_id}': async () => {
    const id = await heldWrite();
    const refused = await body(await owner.json(`/v1/reviews/${id}`, { approve: false }), 200);
    expectContract('POST /v1/reviews/{review_id}', 200, refused);
    expect(refused).toEqual({ execution_id: id, status: 'rejected' });
  },
  'GET /v1/credentials/{credential_id}/limits': async () => {
    const id = await granted(ownerId);
    const { credentialId } = await assistant('Claude', { userId: ownerId, browser: owner });
    await body(
      await put(`/v1/credentials/${credentialId}/data-access/own/${calendarId}/calendar`, {
        state: 'blocked',
      }),
      200,
    );
    const limits = await body(await owner.request(`/v1/credentials/${credentialId}/limits`), 200);
    expectContract('GET /v1/credentials/{credential_id}/limits', 200, limits);
    // What its tool settings come to on the owner's own permission (D263).
    expect((limits as unknown as { grant_id: string }[]).find((l) => l.grant_id === id)).toEqual(
      expect.objectContaining({
        grant_id: id,
        state: 'blocked',
        accounts: null,
        template_ref: 'calendar.read@1',
        owner: expect.objectContaining({ id: ownerId }),
      }),
    );
    // Someone else's permission is never one.
    const theirs = await granted();
    const other = await assistant();
    const held = (await body(
      await member.request(`/v1/credentials/${other.credentialId}/limits`),
      200,
    )) as unknown as { grant_id: string }[];
    expect(held.map((l) => l.grant_id)).not.toContain(theirs);
    expect(
      await body(await member.request(`/v1/credentials/${credentialId}/limits`), 404),
    ).toMatchObject({ reason: 'credential_not_found' });
    await body(
      await put(`/v1/credentials/${credentialId}/data-access/own/${calendarId}/calendar`, {
        state: 'allowed',
      }),
      200,
    );
  },
  'DELETE /v1/credentials/{credential_id}': async () => {
    const { credentialId } = await assistant();
    const path = `/v1/credentials/${credentialId}`;
    // Only its owner can disconnect it.
    expect(await body(await owner.request(path, { method: 'DELETE' }), 404)).toMatchObject({
      reason: 'credential_not_found',
    });
    expect((await member.request(path, { method: 'DELETE' })).status).toBe(204);
    expect((await member.request(path, { method: 'DELETE' })).status).toBe(204);
    const listed = (await body(await member.request('/v1/credentials'), 200)) as unknown as {
      id: string;
      revoked_at: string | null;
    }[];
    expectContract('GET /v1/credentials', 200, listed);
    expect(listed.find((c) => c.id === credentialId)?.revoked_at).toEqual(expect.any(String));
    const live = (await body(
      await member.request('/v1/credentials?include_revoked=false'),
      200,
    )) as unknown as { id: string }[];
    expect(live.map((c) => c.id)).not.toContain(credentialId);
  },
  'POST /v1/credentials/{credential_id}/allow': async () => {
    const { credentialId } = await assistant();
    const path = `/v1/credentials/${credentialId}`;
    expect((await member.request(path, { method: 'DELETE' })).status).toBe(204);
    expect(await body(await owner.json(`${path}/allow`, {}), 404)).toMatchObject({
      reason: 'credential_not_found',
    });
    const allowed = await body(await member.json(`${path}/allow`, {}), 200);
    expectContract('POST /v1/credentials/{credential_id}/allow', 200, allowed);
    expect(allowed).toMatchObject({ id: credentialId, kind: 'mcp_client', revoked_at: null });
    // Allowing one that works changes nothing.
    expect(await body(await member.json(`${path}/allow`, {}), 200)).toMatchObject({
      revoked_at: null,
    });
  },
  'POST /auth/mobile/start': async () => {
    const { url } = await phoneStart();
    expect(url).toMatch(/^http:\/\/localhost:8787\/auth\/mobile\/authorize\?state=[\w.-]+$/);
    const refused = await phone(null, '/auth/mobile/start', {
      method: 'POST',
      body: JSON.stringify({ challenge: 'short', state: randomToken(), platform: 'ios' }),
    });
    expect(await body(refused, 422)).toMatchObject({ reason: 'schema_validation_failed' });
  },
  'GET /auth/mobile/authorize': async () => {
    expect(await body(await phone(null, '/auth/mobile/authorize?state=nope'), 401)).toMatchObject({
      reason: 'expired_login_state',
    });
    // Any page can open the link: a sign-in already in the browser stays, and
    // the return hands over only on the person's own choice (D137).
    const { url, state } = await phoneStart('android');
    const browser = new Browser(() => app);
    await maxSignsIn(browser);
    const opened = await browser.request(url);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe('/app/login?next=%2Fapp%2Fmobile%2Freturn');
    expect((await browser.request('/v1/me')).status).toBe(200);
    // Opening the return itself hands nothing over and signs nobody out.
    const asked = await browser.request('/app/mobile/return');
    expect(asked.status).toBe(302);
    expect(asked.headers.get('location')).toBe('/app/login?next=%2Fapp%2Fmobile%2Freturn');
    expect((await browser.request('/v1/me')).status).toBe(200);
    const choose = (choice: string, origin?: string) =>
      browser.request('/app/mobile/return', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(origin ? { origin } : {}),
        },
        body: new URLSearchParams({ choice }),
      });
    expect((await choose('continue', 'https://elsewhere.example')).status).toBe(403);
    expect((await choose('neither')).status).toBe(422);
    // Continue: the code goes to the app, and the browser stays signed in.
    const back = appLink(await choose('continue'), 'ai.embassys.envoy://auth');
    expect(back.get('state')).toBe(state);
    expect((await browser.request('/v1/me')).status).toBe(200);
    // Use another account: signed out, then a new sign-in hands over and ends, as before.
    expect((await browser.request((await phoneStart('android')).url)).status).toBe(302);
    const another = await choose('another');
    expect(another.status).toBe(303);
    expect(another.headers.get('location')).toBe(
      '/app/login?next=%2Fapp%2Fmobile%2Freturn&signed_out=1',
    );
    expect((await browser.request('/v1/me')).status).toBe(401);
    // Without the sign-in, the return page sends the browser to sign in first.
    const unsigned = await browser.request('/app/mobile/return');
    expect(unsigned.status).toBe(302);
    expect(unsigned.headers.get('location')).toBe('/app/login?next=%2Fapp%2Fmobile%2Freturn');
    await maxSignsIn(browser);
    appLink(await browser.request('/app/mobile/return'), 'ai.embassys.envoy://auth');
    expect((await browser.request('/v1/me')).status).toBe(401);
  },
  'POST /auth/mobile/exchange': async () => {
    const { verifier, code } = await phoneCode();
    const exchange = (json: object) =>
      phone(null, '/auth/mobile/exchange', { method: 'POST', body: JSON.stringify(json) });
    expect(await body(await exchange({ code, verifier: randomToken(48) }), 401)).toMatchObject({
      reason: 'invalid_mobile_exchange',
    });
    // A code is tried once, even with the wrong verifier.
    expect((await exchange({ code, verifier })).status).toBe(401);
    const fresh = await phoneCode();
    const exchanged = await body(await exchange(fresh), 200);
    expectContract('POST /auth/mobile/exchange', 200, exchanged);
    expect(exchanged).toEqual({ session_token: expect.any(String), expires_in: 2592000 });
    expect((await exchange(fresh)).status).toBe(401);
    const token = exchanged.session_token as string;
    expect(await body(await phone(token, '/v1/me'), 200)).toMatchObject({ id: memberId });
    expect(await body(await phone('not-a-session', '/v1/me'), 401)).toMatchObject({
      reason: 'session_expired',
    });
  },
  'POST /auth/mobile/logout': async () => {
    const token = await phoneSignIn();
    expect((await member.json('/auth/mobile/logout', {})).status).toBe(401);
    const out = await body(await phone(token, '/auth/mobile/logout', { method: 'POST' }), 200);
    expectContract('POST /auth/mobile/logout', 200, out);
    expect(out).toEqual({ logout_url: `${BASE}/app/login` });
    expect(await body(await phone(token, '/v1/me'), 401)).toMatchObject({
      reason: 'session_expired',
    });
  },
  'POST /auth/mobile/connections': async () => {
    const connect = { connector_slug: 'google_docs', state: randomToken(), platform: 'ios' };
    // Only a phone app connects this way.
    expect(await body(await member.json('/auth/mobile/connections', connect), 403)).toMatchObject({
      reason: 'human_session_required',
    });
    const token = await phoneSignIn();
    const send = (json: object) =>
      phone(token, '/auth/mobile/connections', { method: 'POST', body: JSON.stringify(json) });
    expect(await body(await send({ ...connect, connector_slug: 'nothing' }), 404)).toMatchObject({
      reason: 'connector_not_found',
    });
    const started = await body(await send(connect), 200);
    expectContract('POST /auth/mobile/connections', 200, started);
    expect(started.authorization_url).toMatch(
      /^http:\/\/localhost:8787\/auth\/mobile\/connections\/open\?ticket=[\w-]{43}$/,
    );
  },
  'GET /auth/mobile/connections/open': async () => {
    expect(
      await body(await phone(null, '/auth/mobile/connections/open?ticket=nope'), 400),
    ).toMatchObject({ reason: 'handshake_unknown' });
    const token = await phoneSignIn();
    // Opens the app's link in a browser signed in as nobody and lets the provider come back.
    const connect = async () => {
      const state = randomToken();
      const started = await body(
        await phone(token, '/auth/mobile/connections', {
          method: 'POST',
          body: JSON.stringify({ connector_slug: 'google_docs', state }),
        }),
        200,
      );
      const browser = new Browser(() => app);
      const opened = await browser.request(started.authorization_url as string);
      expect(opened.status).toBe(302);
      const google = new URL(opened.headers.get('location')!);
      expect(google.searchParams.get('redirect_uri')).toBe(
        `${BASE}/v1/connections/google/callback`,
      );
      expect((await browser.request(started.authorization_url as string)).status).toBe(400);
      const returned = await browser.request(
        `/v1/connections/google/callback?state=${google.searchParams.get('state')}&code=c`,
      );
      expect(returned.status).toBe(302);
      const page = new URL(returned.headers.get('location')!, BASE);
      expect(page.pathname).toBe('/app/connections/callback');
      const back = appLink(
        await browser.request(`${page.pathname}${page.search}`),
        'com.embassys.ios://connection',
      );
      expect(back.get('app_state')).toBe(state);
      // Once handed back, the callback is the web app's own page again.
      expect((await browser.request('/app/connections/callback')).status).toBe(200);
      return `/v1/connections/composio/callback?session_uri=${back.get('session_uri')}`;
    };
    const accounts = async () =>
      ((await (await phone(token, '/v1/connections')).json()) as unknown[]).length;
    const before = await accounts();
    // Someone sent the link is not its owner: the return saves nothing in the
    // browser, and only the app's owner can finish it, once.
    const sent = await connect();
    expect(await accounts()).toBe(before);
    expect(await body(await owner.request(sent), 422)).toMatchObject({
      reason: 'handshake_unknown',
    });
    expect(await body(await phone(token, sent), 422)).toMatchObject({
      reason: 'handshake_unknown',
    });
    expect(await accounts()).toBe(before);
    // The app finishes the connection as its owner.
    const finish = await connect();
    const connected = await body(await phone(token, finish), 200);
    expect(connected).toMatchObject({ connector_slug: 'google_docs', status: 'connected' });
    expect(await accounts()).toBe(before + 1);
    expect((await phone(token, finish)).status).toBe(422);
  },
  'POST /auth/delegations': async () => {
    const { credentialId, clientId } = await assistant();
    const token = await phoneSignIn();
    expect(
      (await member.request(`/v1/credentials/${credentialId}`, { method: 'DELETE' })).status,
    ).toBe(204);
    const delegate = (json: object) =>
      phone(token, '/auth/delegations', { method: 'POST', body: JSON.stringify(json) });
    expect(
      await body(await delegate({ client_id: crypto.randomUUID(), name: 'Claude' }), 404),
    ).toMatchObject({ reason: 'credential_not_found' });
    const allowed = await body(await delegate({ client_id: clientId, name: 'Claude' }), 201);
    expectContract('POST /auth/delegations', 201, allowed);
    expect(allowed).toEqual({ credential_id: credentialId, client_id: clientId });
    const listed = (await body(await member.request('/v1/credentials'), 200)) as unknown as {
      id: string;
      revoked_at: string | null;
    }[];
    expect(listed.find((c) => c.id === credentialId)?.revoked_at).toBeNull();
  },
  'POST /v1/push-devices': async () => {
    // Registering goes through central's relay; this server is not on central
    // (the whole flow is in central-admin.test.ts).
    const device = {
      platform: 'fcm',
      app_id: 'ai.embassys.app',
      environment: 'production',
      token: 'f'.repeat(40),
      public_key: 'BAAA',
      auth_secret: 'AAAA',
    };
    expect(await body(await member.json('/v1/push-devices', device), 403)).toMatchObject({
      reason: 'mobile_session_required',
    });
    const token = await phoneSignIn();
    const register = (json: object) =>
      phone(token, '/v1/push-devices', { method: 'POST', body: JSON.stringify(json) });
    expect(await body(await register(device), 422)).toMatchObject({
      reason: 'invalid_device_key',
    });
    expect(await body(await register({ ...device, extra: 1 }), 422)).toMatchObject({
      reason: 'schema_validation_failed',
    });
  },
  'POST /v1/location/devices': async () => {
    const token = await phoneSignIn();
    const install = crypto.randomUUID();
    const connect = (
      json: object,
      headers: Record<string, string> = { 'x-envoy-install': install },
    ) =>
      phone(token, '/v1/location/devices', { method: 'POST', body: JSON.stringify(json), headers });
    expect(
      await body(await member.json('/v1/location/devices', { name: 'Phone' }), 403),
    ).toMatchObject({ reason: 'mobile_session_required' });
    expect(await body(await connect({ name: 'Phone' }, {}), 422)).toMatchObject({
      reason: 'install_required',
    });
    expect(await body(await connect({ name: '   ' }), 422)).toMatchObject({
      reason: 'name_invalid',
    });
    const created = await body(await connect({ name: "  Max's   phone " }), 201);
    // 201 for a new device, in the contract's 200 shape.
    expectContract('POST /v1/location/devices', 200, created);
    expect(created).toMatchObject({
      backend: 'internal.location',
      connector_slug: 'envoy_location',
      connector_display_name: 'Your location',
      external_account_label: "Max's phone",
      granted_scopes: [],
      status: 'connected',
      this_device: true,
    });
    // Connecting again renames it.
    const again = await body(await connect({ name: 'Work phone' }), 200);
    expect(again).toMatchObject({ id: created.id, external_account_label: 'Work phone' });
    // Seen from the web, it is not this device; it renames there too.
    const listed = (await body(await member.request('/v1/connections'), 200)) as unknown as {
      id: string;
      this_device: boolean;
    }[];
    expect(listed.find((c) => c.id === created.id)).toMatchObject({ this_device: false });
    const renamed = await body(
      await member.request(`/v1/connections/${created.id as string}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Phone' }),
      }),
      200,
    );
    expect(renamed).toMatchObject({ external_account_label: 'Phone' });
    // It is connected on the phone, never through a provider.
    expect(
      await body(
        await member.json('/v1/connections/start', {
          connector_slug: 'envoy_location',
          redirect_uri: `${BASE}/app/connections/callback`,
        }),
        422,
      ),
    ).toMatchObject({ reason: 'connector_does_not_use_oauth' });
  },
  'GET /v1/location/asks': async () => {
    const token = await phoneSignIn();
    const headers = { 'x-envoy-install': crypto.randomUUID() };
    expect(await body(await member.request('/v1/location/asks'), 403)).toMatchObject({
      reason: 'mobile_session_required',
    });
    // A phone that is not a location device has nothing to answer.
    const none = await body(await phone(token, '/v1/location/asks', { headers }), 200);
    expectContract('GET /v1/location/asks', 200, none);
    expect(none).toEqual({ asks: [] });
    await body(
      await phone(token, '/v1/location/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'Phone' }),
        headers,
      }),
      201,
    );
    const ask = await locationAsk(headers['x-envoy-install']);
    expect(await body(await phone(token, '/v1/location/asks', { headers }), 200)).toEqual({
      asks: [ask],
    });
    expect(await body(await phone(token, '/v1/location/asks'), 200)).toEqual({ asks: [] });
  },
  'POST /v1/location/asks/{ask_id}': async () => {
    const token = await phoneSignIn();
    const headers = { 'x-envoy-install': crypto.randomUUID() };
    await body(
      await phone(token, '/v1/location/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'Phone' }),
        headers,
      }),
      201,
    );
    const ask = await locationAsk(headers['x-envoy-install']);
    const answer = (id: string, json: object, sent = headers) =>
      phone(token, `/v1/location/asks/${id}`, {
        method: 'POST',
        body: JSON.stringify(json),
        headers: sent,
      });
    const fix = {
      latitude: 51.5,
      longitude: -0.12,
      accuracy_m: 12,
      captured_at: new Date().toISOString(),
    };
    expect(
      await body(await answer(ask, { ...fix, captured_at: '2020-01-01T00:00:00Z' }), 422),
    ).toMatchObject({ reason: 'location_stale' });
    expect(await body(await answer(ask, { ...fix, latitude: 91 }), 422)).toMatchObject({
      reason: 'schema_validation_failed',
    });
    // Only the install it asks answers it.
    expect(
      await body(await answer(ask, fix, { 'x-envoy-install': crypto.randomUUID() }), 404),
    ).toMatchObject({ reason: 'location_ask_not_found' });
    expect((await answer(ask, fix)).status).toBe(204);
    // The first answer wins, and is kept only encrypted.
    expect(await body(await answer(ask, fix), 404)).toMatchObject({
      reason: 'location_ask_not_found',
    });
    const stored = await harness.storage.system.deviceAsks.get(idOf('deviceAsk', ask), new Date());
    expect(stored?.answer).toEqual(expect.any(String));
    expect(stored?.answer).not.toContain('51.5');
  },
  'POST /v1/calendar/devices': async () => {
    const token = await phoneSignIn();
    const install = crypto.randomUUID();
    const connect = (
      json: object,
      headers: Record<string, string> = { 'x-envoy-install': install },
    ) =>
      phone(token, '/v1/calendar/devices', { method: 'POST', body: JSON.stringify(json), headers });
    expect(
      await body(await member.json('/v1/calendar/devices', { name: 'Phone' }), 403),
    ).toMatchObject({ reason: 'mobile_session_required' });
    expect(await body(await connect({ name: 'Phone' }, {}), 422)).toMatchObject({
      reason: 'install_required',
    });
    const created = await body(await connect({ name: 'iPad' }), 201);
    expectContract('POST /v1/calendar/devices', 200, created);
    expect(created).toMatchObject({
      backend: 'internal.calendar',
      connector_slug: 'envoy_calendar',
      connector_display_name: 'Device calendar',
      external_account_label: 'iPad',
      this_device: true,
    });
    // The same install as a location device is another account.
    const location = await body(
      await phone(token, '/v1/location/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'iPad' }),
        headers: { 'x-envoy-install': install },
      }),
      201,
    );
    expect(location.id).not.toBe(created.id);
    expect(await body(await connect({ name: 'Work iPad' }), 200)).toMatchObject({
      id: created.id,
      external_account_label: 'Work iPad',
    });
  },
  'GET /v1/calendar/asks': async () => {
    const token = await phoneSignIn();
    const headers = { 'x-envoy-install': crypto.randomUUID() };
    expect(await body(await member.request('/v1/calendar/asks'), 403)).toMatchObject({
      reason: 'mobile_session_required',
    });
    const none = await body(await phone(token, '/v1/calendar/asks', { headers }), 200);
    expectContract('GET /v1/calendar/asks', 200, none);
    expect(none).toEqual({ asks: [] });
    await body(
      await phone(token, '/v1/calendar/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'Phone' }),
        headers,
      }),
      201,
    );
    const question = {
      kind: 'read',
      window: { start: '2026-10-20T00:00:00.000Z', end: '2026-10-21T00:00:00.000Z' },
      fields: ['id', 'time', 'status'],
      event: null,
    };
    const id = await locationAsk(
      headers['x-envoy-install'],
      'device-calendar',
      'calendar.events',
      question,
    );
    const listed = await body(await phone(token, '/v1/calendar/asks', { headers }), 200);
    expectContract('GET /v1/calendar/asks', 200, listed);
    // Embassy's additions (D54): whether the owner checks it, and who asked.
    const asked = {
      review: false,
      requester: { id: expect.any(String), display_name: 'Max', handle: 'max' },
      assistant: expect.any(String),
    };
    expect(listed).toEqual({ asks: [{ id, ...question, ...asked }] });
    expect(await body(await phone(token, '/v1/calendar/asks'), 200)).toEqual({ asks: [] });
  },
  'GET /v1/calendar/asks/{ask_id}': async () => {
    const token = await phoneSignIn();
    const headers = { 'x-envoy-install': crypto.randomUUID() };
    await body(
      await phone(token, '/v1/calendar/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'Phone' }),
        headers,
      }),
      201,
    );
    const question = {
      kind: 'create',
      window: null,
      fields: ['event_id', 'status'],
      event: { title: 'Lunch', start: '2026-10-21T12:00:00Z', end: '2026-10-21T13:00:00Z' },
    };
    const id = await locationAsk(
      headers['x-envoy-install'],
      'device-calendar',
      'calendar.write',
      question,
    );
    const read = await body(await phone(token, `/v1/calendar/asks/${id}`, { headers }), 200);
    expectContract('GET /v1/calendar/asks/{ask_id}', 200, read);
    expect(read).toEqual({
      id,
      ...question,
      review: false,
      requester: { id: expect.any(String), display_name: 'Max', handle: 'max' },
      assistant: expect.any(String),
    });
    // Another install, or none, is not asked.
    expect(
      await body(
        await phone(token, `/v1/calendar/asks/${id}`, {
          headers: { 'x-envoy-install': crypto.randomUUID() },
        }),
        404,
      ),
    ).toMatchObject({ reason: 'calendar_ask_not_found' });
    expect(
      await body(await phone(token, `/v1/calendar/asks/${crypto.randomUUID()}`, { headers }), 404),
    ).toMatchObject({ reason: 'calendar_ask_not_found' });
  },
  'POST /v1/calendar/asks/{ask_id}': async () => {
    const token = await phoneSignIn();
    const headers = { 'x-envoy-install': crypto.randomUUID() };
    await body(
      await phone(token, '/v1/calendar/devices', {
        method: 'POST',
        body: JSON.stringify({ name: 'Phone' }),
        headers,
      }),
      201,
    );
    const install = headers['x-envoy-install'];
    const read = await locationAsk(install, 'device-calendar', 'calendar.events', {
      kind: 'read',
      window: { start: '2026-10-20T00:00:00.000Z', end: '2026-10-21T00:00:00.000Z' },
      fields: ['id', 'time', 'status'],
      event: null,
    });
    const answer = (id: string, json: object) =>
      phone(token, `/v1/calendar/asks/${id}`, {
        method: 'POST',
        body: JSON.stringify(json),
        headers,
      });
    const event = (start: string, end: string, extra: object = {}) => ({
      id: `e-${start}`,
      time: { kind: 'timed', start, end, timezone: 'Europe/London' },
      ...extra,
    });
    // Exactly one of records, event_id or error.
    expect(await body(await answer(read, { records: [], error: 'x' }), 422)).toMatchObject({
      reason: 'calendar_answer_invalid',
    });
    expect(await body(await answer(read, { error: 'not_a_refusal' }), 422)).toMatchObject({
      reason: 'calendar_answer_invalid',
    });
    expect(await body(await answer(read, { event_id: 'e1' }), 422)).toMatchObject({
      reason: 'calendar_answer_invalid',
    });
    expect(
      await body(await answer(read, { records: [{ ...event('2026-10-20T09:00:00Z', 'x') }] }), 422),
    ).toMatchObject({ reason: 'calendar_answer_invalid' });
    expect(
      await body(
        await answer(read, {
          records: [event('2026-10-20T09:00:00Z', '2026-10-20T10:00:00Z', { colour: 'red' })],
        }),
        422,
      ),
    ).toMatchObject({ reason: 'calendar_answer_invalid' });
    expect(await body(await answer(crypto.randomUUID(), { records: [] }), 404)).toMatchObject({
      reason: 'calendar_ask_not_found',
    });
    const ok = await answer(read, {
      records: [
        event('2026-10-20T15:00:00+01:00', '2026-10-20T16:00:00+01:00', { title: 'Not asked' }),
        event('2026-10-19T09:00:00Z', '2026-10-19T10:00:00Z'),
        event('2026-10-20T08:00:00Z', '2026-10-20T09:00:00Z', { status: 'tentative' }),
      ],
    });
    expect(ok.status).toBe(204);
    expect(await body(await answer(read, { records: [] }), 404)).toMatchObject({
      reason: 'calendar_ask_not_found',
    });
    const stored = await harness.storage.system.deviceAsks.get(idOf('deviceAsk', read), new Date());
    expect(stored?.answer).not.toContain('2026-10-20');
    // A new event's ID, or why the device cannot.
    const create = await locationAsk(install, 'device-calendar', 'calendar.write', {
      kind: 'create',
      window: null,
      fields: ['event_id', 'status'],
      event: { title: 'Lunch', start: '2026-10-21T12:00:00Z', end: '2026-10-21T13:00:00Z' },
    });
    expect(await body(await answer(create, { records: [] }), 422)).toMatchObject({
      reason: 'calendar_answer_invalid',
    });
    expect((await answer(create, { error: 'calendar_not_chosen' })).status).toBe(204);
  },
  'DELETE /v1/push-devices/{device_id}': async () => {
    const path = `/v1/push-devices/${crypto.randomUUID()}`;
    expect(await body(await member.request(path, { method: 'DELETE' }), 404)).toMatchObject({
      reason: 'device_not_found',
    });
    expect((await member.request('/v1/push-devices/nope', { method: 'DELETE' })).status).toBe(422);
  },
  'POST /v1/blocks': async () => {
    const given = await granted();
    const asked = await ask();
    const blocked = await body(await owner.json('/v1/blocks', { handle: '@max' }), 201);
    expectContract('POST /v1/blocks', 201, blocked);
    expect(blocked).toMatchObject({
      blocked: { id: memberId, handle: 'max', display_name: 'Max' },
      grants_revoked: expect.any(Number),
      requests_withdrawn: expect.any(Number),
    });
    // What the owner gave ended as one that ran out, so Max isn't told he was blocked (D144).
    expect(await body(await member.request(`/v1/grants/${given}`), 200)).toMatchObject({
      status: 'expired',
      revoke_reason: null,
    });
    expect(await body(await member.request(`/v1/requests/${asked}`), 200)).toMatchObject({
      status: 'expired',
    });
    // Blocking again changes nothing; nobody, and oneself, can't be blocked.
    expect(await body(await owner.json('/v1/blocks', { handle: 'max' }), 201)).toMatchObject({
      grants_revoked: 0,
      requests_withdrawn: 0,
    });
    expect(await body(await owner.json('/v1/blocks', { handle: 'nobody' }), 404)).toMatchObject({
      reason: 'user_not_found',
    });
    const me = (await body(await owner.request('/v1/me'), 200)) as { handle: string };
    expect(await body(await owner.json('/v1/blocks', { handle: me.handle }), 422)).toMatchObject({
      reason: 'self_block',
    });
    expect((await owner.json('/v1/blocks', {})).status).toBe(422);
    await owner.request(`/v1/blocks/${memberId}`, { method: 'DELETE' });
  },
  'GET /v1/blocks': async () => {
    expect(await body(await owner.request('/v1/blocks'), 200)).toEqual([]);
    await body(await owner.json('/v1/blocks', { handle: 'max' }), 201);
    const list = await body(await owner.request('/v1/blocks'), 200);
    expectContract('GET /v1/blocks', 200, list);
    expect(list).toEqual([{ id: memberId, handle: 'max', display_name: 'Max', avatar_url: null }]);
    // Each person's own.
    expect(await body(await member.request('/v1/blocks'), 200)).toEqual([]);
    await owner.request(`/v1/blocks/${memberId}`, { method: 'DELETE' });
  },
  'DELETE /v1/blocks/{user_id}': async () => {
    const given = await granted();
    await body(await owner.json('/v1/blocks', { handle: 'max' }), 201);
    expect((await owner.request(`/v1/blocks/${memberId}`, { method: 'DELETE' })).status).toBe(204);
    expect((await owner.request(`/v1/blocks/${memberId}`, { method: 'DELETE' })).status).toBe(204);
    expect(await body(await owner.request('/v1/blocks'), 200)).toEqual([]);
    // Unblocking restores nothing.
    expect(await body(await member.request(`/v1/grants/${given}`), 200)).toMatchObject({
      status: 'expired',
    });
    expect(
      await body(await owner.request('/v1/blocks/not%20an%20id', { method: 'DELETE' }), 404),
    ).toMatchObject({ reason: 'block_not_found' });
  },
  'PUT /v1/access/nicknames/{target_id}': async () => {
    const id = await granted();
    const path = (target: string) => `/v1/access/nicknames/${target}`;
    // Only someone they dealt with can be named.
    expect(await body(await put(path(crypto.randomUUID()), { nickname: 'Mx' }), 404)).toMatchObject(
      { reason: 'sharing_relationship_not_found' },
    );
    expect((await put(path(memberId), { nickname: '' })).status).toBe(422);
    const named = await body(await put(path(memberId), { nickname: ' Maxi ' }), 200);
    expectContract('PUT /v1/access/nicknames/{target_id}', 200, named);
    expect(named).toEqual({ nickname: 'Maxi' });
    // The owner's list shows it, and finds the person by it.
    const given = (await body(
      await owner.request('/v1/access?role=owner&target=maxi'),
      200,
    )) as unknown as { grants: { grant_id: string; nickname: string | null }[] };
    expect(given.grants.find((g) => g.grant_id === id)?.nickname).toBe('Maxi');
    // It is the owner's alone.
    const received = (await body(
      await member.request('/v1/access?role=requester'),
      200,
    )) as unknown as { grants: { grant_id: string; nickname: string | null }[] };
    expect(received.grants.find((g) => g.grant_id === id)?.nickname).toBeNull();
    expect(await body(await put(path(memberId), { nickname: null }), 200)).toEqual({
      nickname: null,
    });
    expect((await owner.request('/v1/access?role=owner&target=maxi')).status).toBe(404);
  },
  'POST /v1/share-links': async () => {
    const created = await shareLink();
    expectContract('POST /v1/share-links', 201, created);
    expect(created.token).toMatch(/^envoy_link_/);
    expect(created.link).toMatchObject({
      status: 'active',
      label: 'For the plumber',
      token_prefix: created.token.slice('envoy_link_'.length, 'envoy_link_'.length + 12),
      template_ref: 'calendar.read@1',
      connector_slug: 'google_calendar',
      params: {
        window: { start: '2030-01-02T00:00:00Z', end: '2030-01-03T00:00:00Z' },
        show_titles: true,
      },
      returned_fields: ['id', 'title', 'time', 'status'],
      max_uses: 3,
      use_count: 0,
      data_window: null,
    });
    expect(JSON.stringify(created.link)).not.toContain(created.token);
    const refused = async (over: Record<string, unknown>, status: number, reason: string) =>
      expect(
        await body(
          await owner.json('/v1/share-links', {
            template: 'calendar.read@1',
            connection_id: calendarId,
            params: {
              window: { start: '2030-01-02T00:00:00Z', end: '2030-01-03T00:00:00Z' },
              show_titles: true,
            },
            bindings: CALENDAR,
            expires_in_hours: 24,
            ...over,
          }),
          status,
        ),
      ).toMatchObject({ reason });
    await refused({ template: 'calendar.write@1' }, 422, 'template_not_shareable');
    await refused({ template: 'location.read@1' }, 422, 'template_not_shareable');
    await refused({ template: 'nothing.here@1' }, 404, 'template_not_found');
    await refused({ expires_in_hours: 169 }, 422, 'expiry_too_long');
    // Never a crowd's link, and never unlimited: a link given no number of uses allows one (D148).
    await refused({ max_uses: 101 }, 422, 'max_uses_invalid');
    // Sent as null, and left out (JSON drops undefined).
    for (const unset of [null, undefined])
      expect((await shareLink({ max_uses: unset })).link).toMatchObject({ max_uses: 1 });
    await refused({ data_window: { mode: 'last_n_days', days: 7 } }, 422, 'window_not_supported');
    await refused({ connection_id: crypto.randomUUID() }, 404, 'connector_not_found');
    await refused({ returned_fields: ['id'] }, 422, 'no_fields_left');
    await refused({ params: { window: { start: '2030-01-02T00:00:00Z' } } }, 422, 'invalid_input');
    expect((await owner.json('/v1/share-links', { template: 'calendar.read@1' })).status).toBe(422);
    expect((await new Browser(() => app).json('/v1/share-links', {})).status).toBe(401);
  },
  'GET /v1/share-links': async () => {
    const live = await shareLink();
    const ended = await shareLink();
    await owner.json(`/v1/share-links/${ended.link.id}/revoke`, {});
    const response = await owner.request('/v1/share-links?limit=100');
    const list = (await body(response, 200)) as unknown as { id: string }[];
    expectContract('GET /v1/share-links', 200, list);
    expect(list.map((l) => l.id)).toContain(live.link.id);
    expect(list.map((l) => l.id)).not.toContain(ended.link.id);
    const all = (await body(
      await owner.request('/v1/share-links?include_inactive=true&limit=1'),
      200,
    )) as unknown as { id: string }[];
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe(ended.link.id);
    const cursor = (
      await owner.request('/v1/share-links?include_inactive=true&limit=1')
    ).headers.get('x-next-cursor')!;
    const next = (await body(
      await owner.request(`/v1/share-links?include_inactive=true&limit=1&cursor=${cursor}`),
      200,
    )) as unknown as { id: string }[];
    expect(next[0]!.id).toBe(live.link.id);
    // Nobody else's.
    expect(await body(await member.request('/v1/share-links'), 200)).toEqual([]);
    expect((await owner.request('/v1/share-links?limit=0')).status).toBe(422);
    expect((await owner.request('/v1/share-links?include_inactive=maybe')).status).toBe(422);
    expect(await body(await owner.request('/v1/share-links?cursor=nope'), 400)).toMatchObject({
      reason: 'cursor_invalid',
    });
    expect((await new Browser(() => app).request('/v1/share-links')).status).toBe(401);
  },
  'GET /v1/share-links/{link_id}': async () => {
    const { link } = await shareLink();
    const one = await body(await owner.request(`/v1/share-links/${link.id}`), 200);
    expectContract('GET /v1/share-links/{link_id}', 200, one);
    expect(one).toEqual(link);
    expect(await body(await member.request(`/v1/share-links/${link.id}`), 404)).toMatchObject({
      reason: 'share_link_not_found',
    });
    expect((await owner.request('/v1/share-links/nope')).status).toBe(422);
  },
  'POST /v1/share-links/{link_id}/revoke': async () => {
    const { link, token } = await shareLink();
    const path = `/v1/share-links/${link.id}/revoke`;
    expect(await body(await member.json(path, {}), 404)).toMatchObject({
      reason: 'share_link_not_found',
    });
    const revoked = await body(await owner.json(path, { reason: 'Job done' }), 200);
    expectContract('POST /v1/share-links/{link_id}/revoke', 200, revoked);
    expect(revoked).toMatchObject({ status: 'revoked', revoke_reason: 'Job done' });
    // Again, it answers as it is.
    expect(await body(await owner.json(path, {}), 200)).toMatchObject({
      revoke_reason: 'Job done',
    });
    const visitor = new Browser(() => app);
    expect(await body(await visitor.json('/v1/share-links/redeem', { token }), 410)).toMatchObject({
      reason: 'grant_revoked',
    });
  },
  'POST /v1/share-links/redeem': async () => {
    const { link, token } = await shareLink({ max_uses: 1 });
    // Anyone holding the token, with no account.
    const visitor = new Browser(() => app);
    const read = await body(await visitor.json('/v1/share-links/redeem', { token }), 200);
    expectContract('POST /v1/share-links/redeem', 200, read);
    expect(read).toMatchObject({
      grant_id: link.id,
      template: 'calendar.read@1',
      returned_fields: ['id', 'title', 'time', 'status'],
      effective_query: 'calendar.events',
      untrusted_content: true,
    });
    const [event] = read.records as Record<string, unknown>[];
    expect(event).toMatchObject({ id: 'e1', title: 'Dentist' });
    // Only the parts the owner shares.
    expect(event).not.toHaveProperty('description');
    // Its one use is spent.
    expect(await body(await visitor.json('/v1/share-links/redeem', { token }), 410)).toMatchObject({
      reason: 'link_exhausted',
    });
    expect(await body(await owner.request(`/v1/share-links/${link.id}`), 200)).toMatchObject({
      use_count: 1,
    });
    // Its owner is told of the use as it happens (D148).
    await expect
      .poll(async () => await harness.storage.system.notifications.open(`${link.id}:1`))
      .toEqual([
        expect.objectContaining({
          kind: 'share_link_used',
          userId: ownerId,
          payload: expect.objectContaining({ uses: 1, max_uses: 1, label: 'For the plumber' }),
        }),
      ]);
    // The owner's activity shows it as a link's use.
    const log = (await body(
      await owner.request(`/v1/access-log?role=owner&grant_id=${link.id}`),
      200,
    )) as unknown as Record<string, unknown>[];
    expect(log[0]).toMatchObject({
      grant_id: link.id,
      share_link_id: link.id,
      subject_kind: 'link',
      requester: null,
      outcome: 'ok',
    });
    const other = await shareLink();
    expect(
      await body(
        await visitor.json('/v1/share-links/redeem', {
          token: other.token,
          params: { window: { start: '2030-01-01T00:00:00Z', end: '2030-01-03T00:00:00Z' } },
        }),
        403,
      ),
    ).toMatchObject({ reason: 'param_not_narrowable' });
    expect(
      await body(await visitor.json('/v1/share-links/redeem', { token: 'envoy_link_nope' }), 403),
    ).toMatchObject({ reason: 'link_not_found' });
    expect((await visitor.json('/v1/share-links/redeem', {})).status).toBe(422);
  },
  'POST /v1/saved-links': async () => {
    const { link, token } = await shareLink();
    const saved = await body(
      await member.json('/v1/saved-links', {
        link: `${BASE}/app/share#${token}`,
        nickname: 'Plumber visit',
      }),
      201,
    );
    expectContract('POST /v1/saved-links', 201, saved);
    expect(saved).toMatchObject({
      target: `link:${saved.id as string}`,
      kind: 'saved_link',
      nickname: 'Plumber visit',
      owner: { id: ownerId },
      status: 'active',
      template: 'calendar.read@1',
      remaining_uses: 3,
      returned_fields: ['id', 'title', 'time', 'status'],
    });
    // Saving reads nothing.
    expect(await body(await owner.request(`/v1/share-links/${link.id}`), 200)).toMatchObject({
      use_count: 0,
    });
    // It is listed with what they use, in the contract's shape.
    const access = (await body(
      await member.request('/v1/access?role=requester'),
      200,
    )) as unknown as { saved_links: { id: string }[] };
    expect(access.saved_links.map((s) => s.id)).toContain(saved.id);
    expect(
      await body(
        await member.json('/v1/saved-links', { link: 'https://elsewhere.example/x' }),
        422,
      ),
    ).toMatchObject({ reason: 'share_link_invalid' });
    expect(
      await body(await member.json('/v1/saved-links', { link: 'envoy_link_nope' }), 404),
    ).toMatchObject({ reason: 'share_link_not_found' });
  },
  'PATCH /v1/saved-links/{identifier}': async () => {
    const { token } = await shareLink();
    const saved = await body(await member.json('/v1/saved-links', { link: token }), 201);
    const path = `/v1/saved-links/${saved.id as string}`;
    const renamed = await body(await patch(path, { nickname: 'Week' }, member), 200);
    expectContract('PATCH /v1/saved-links/{identifier}', 200, renamed);
    expect(renamed).toEqual({ id: saved.id, nickname: 'Week' });
    expect(await body(await patch(path, { nickname: 'Mine' }), 404)).toMatchObject({
      reason: 'saved_link_not_found',
    });
  },
  'DELETE /v1/saved-links/{identifier}': async () => {
    const { token } = await shareLink();
    const saved = await body(await member.json('/v1/saved-links', { link: token }), 201);
    const path = `/v1/saved-links/${saved.id as string}`;
    const removed = await body(await member.request(path, { method: 'DELETE' }), 200);
    expectContract('DELETE /v1/saved-links/{identifier}', 200, removed);
    expect(removed).toEqual({ removed: true });
    const access = (await body(
      await member.request('/v1/access?role=requester'),
      200,
    )) as unknown as { saved_links: { id: string }[] };
    expect(access.saved_links.map((s) => s.id)).not.toContain(saved.id);
  },
  'GET /v1/access': async () => {
    const id = await granted();
    const given = await body(await owner.request('/v1/access?role=owner&status=active'), 200);
    expectContract('GET /v1/access', 200, given);
    expect(keys(given)).toEqual(exampleKeys('access-owner'));
    const item = (given.grants as Record<string, unknown>[]).find((g) => g.grant_id === id);
    expect(keys(item)).toEqual(exampleKeys('access-owner-item'));
    expect(item).toMatchObject({
      template: 'calendar.read@1',
      connector: 'google_calendar',
      requester: { id: memberId, target: `user:${memberId}` },
    });
    const held = await body(await member.request(`/v1/access?target=admin%40example.com`), 200);
    const mine = (held.grants as Record<string, unknown>[]).find((g) => g.grant_id === id);
    // Less `this_assistant`, which only an assistant's own call is given.
    expect(keys(mine)).toEqual(
      exampleKeys('access-requester-item').filter((key) => key !== 'this_assistant'),
    );
    // The holder's own access is usable, the owner's given access not.
    expect(mine).toMatchObject({
      usable_by_this_agent: true,
      review_requirements: { before_release: false },
    });
    expect(item).toMatchObject({ usable_by_this_agent: false });
    // `include_own=false` leaves out the owner's own agents' permissions, either way.
    const own = await granted(ownerId);
    const ids = async (path: string) =>
      ((await body(await owner.request(path), 200)).grants as { grant_id: string }[]).map(
        (g) => g.grant_id,
      );
    expect(await ids('/v1/access?role=owner')).toEqual(expect.arrayContaining([id, own]));
    const others = await ids('/v1/access?role=owner&include_own=false');
    expect(others).toContain(id);
    expect(others).not.toContain(own);
    expect(await ids('/v1/access?role=requester')).toContain(own);
    expect(await ids('/v1/access?role=requester&include_own=false')).not.toContain(own);
    expect(
      await body(await owner.request('/v1/access?role=owner&include_own=no'), 422),
    ).toMatchObject({ reason: 'filter_invalid' });
  },
  'GET /v1/connections': async () => {
    const list = await body(await owner.request('/v1/connections'), 200);
    expectContract('GET /v1/connections', 200, list);
    const rows = list as unknown as Record<string, unknown>[];
    expect(keys(rows[0])).toEqual(exampleKeys('connection'));
    const mine = rows.filter((c) => c.external_account_label === 'owner@gmail.com');
    expect(new Set(mine.map((c) => c.connector_slug))).toEqual(
      new Set(['google_calendar', 'google_docs', 'google_gmail']),
    );
    // The apps approve only with accounts on a backend they know.
    expect(new Set(mine.map((c) => c.backend))).toEqual(new Set(['composio.sessions']));
    expect(mine.find((c) => c.id === calendarId)).toMatchObject({
      connector_slug: 'google_calendar',
      connector_display_name: 'Google Calendar',
      status: 'connected',
      visible_on_profile: false,
      this_device: false,
    });
  },
  'GET /v1/catalog': async () => {
    // Public: an app draws it before anyone signs in.
    const visitor = new Browser(() => app);
    const response = await visitor.request('/v1/catalog');
    const body = (await response.json()) as typeof catalogJson;
    expect(response.status).toBe(200);
    // Envoy's catalog, with Outlook offered: Envoy lists its mail as disabled,
    // and has no Outlook calendar, which serves Envoy's calendar contracts.
    const outlookCalendar = 'microsoft_outlook_calendar';
    const servedBy = catalogJson.served_by as Record<string, string[]>;
    // The contracts Outlook's tools run, beside Envoy's own Outlook templates.
    const ADDED: Record<string, string[]> = {
      'calendar.read': [outlookCalendar],
      'calendar.write': [outlookCalendar],
      'email.query': ['microsoft_outlook'],
      'email.send_to': ['microsoft_outlook'],
      // Changing and deleting events, which Envoy has not got (D261).
      'calendar.update': ['google_calendar', outlookCalendar],
      // Todoist's, which Envoy has not got (D189).
      'tasks.read': ['todoist'],
      'tasks.create': ['todoist'],
      'tasks.update': ['todoist'],
    };
    expect(body.version.startsWith(`${catalogJson.version}+`)).toBe(true);
    expect(body).toEqual({
      ...catalogJson,
      version: body.version,
      // Todoist's tasks, a kind Envoy has not got, drawn by the apps' generic layout (D154).
      kinds: [
        ...catalogJson.kinds,
        expect.objectContaining({ id: 'task', display_name: 'Tasks', renderer: 'generic' }),
      ],
      capabilities: [
        ...catalogJson.capabilities,
        // Drawn by the apps' generic layout; the web app draws the change itself (D261).
        expect.objectContaining({
          id: 'calendar.update',
          effect: 'mutation',
          connectors: ['google_calendar', outlookCalendar],
          mcp: { tool: 'update_calendar' },
          renderer: 'generic',
          // Google tells the guests as the owner chooses, in Envoy's words for adding an event.
          options: [
            expect.objectContaining({
              name: 'send_updates',
              label: 'Invitations',
              connectors: ['google_calendar'],
            }),
          ],
        }),
        expect.objectContaining({ id: 'tasks.list', effect: 'read', connectors: ['todoist'] }),
        expect.objectContaining({
          id: 'tasks.create',
          effect: 'mutation',
          connectors: ['todoist'],
        }),
        expect.objectContaining({
          id: 'tasks.update',
          effect: 'mutation',
          connectors: ['todoist'],
          mcp: { tool: 'update_task' },
          present: expect.objectContaining({
            asks: 'change a task in your tasks',
            review: 'wants to change a task in your tasks',
          }),
        }),
      ],
      contracts: {
        ...catalogJson.contracts,
        'calendar.update': 'calendar.update',
        'tasks.read': 'tasks.list',
        'tasks.create': 'tasks.create',
        'tasks.update': 'tasks.update',
      },
      connectors: [
        ...catalogJson.connectors.map((c) =>
          c.slug === 'microsoft_outlook' ? { ...c, availability: 'enabled' } : c,
        ),
        {
          slug: outlookCalendar,
          kind: 'calendar',
          provider: 'microsoft',
          display_name: 'Outlook Calendar',
          availability: 'enabled',
          platforms: ['android', 'apple', 'web'],
          connect: 'oauth',
        },
        {
          slug: 'todoist',
          kind: 'task',
          provider: 'todoist',
          display_name: 'Todoist',
          availability: 'enabled',
          platforms: ['android', 'apple', 'web'],
          connect: 'oauth',
        },
      ],
      served_by: Object.fromEntries(
        [...new Set([...Object.keys(servedBy), ...Object.keys(ADDED)])].map((id) => [
          id,
          [...(servedBy[id] ?? []), ...(ADDED[id] ?? [])],
        ]),
      ),
    });
    const etag = response.headers.get('etag')!;
    expect(etag).toBe(`"${body.version}"`);
    const again = await visitor.request('/v1/catalog', { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
  },
  'GET /v1/connectors': async () => {
    const list = (await body(await owner.request('/v1/connectors'), 200)) as unknown as {
      slug: string;
      id: string;
      templates: { ref: string }[];
    }[];
    expectContract('GET /v1/connectors', 200, list);
    expect(keys(list[0])).toEqual(exampleKeys('connector'));
    expect(Object.fromEntries(list.map((c) => [c.slug, c.templates.map((t) => t.ref)]))).toEqual({
      envoy_calendar: ['calendar.read@1', 'calendar.write@1'],
      envoy_location: ['location.read@1'],
      google_calendar: ['calendar.read@1', 'calendar.update@1', 'calendar.write@1'],
      google_gmail: ['email.query@1', 'email.send_to@1'],
      microsoft_outlook: ['email.query@1', 'email.send_to@1'],
      microsoft_outlook_calendar: ['calendar.read@1', 'calendar.update@1', 'calendar.write@1'],
      todoist: ['tasks.create@1', 'tasks.read@1', 'tasks.update@1'],
      google_docs: [
        'docs.append@1',
        'docs.comment@2',
        'docs.create@1',
        'docs.replace@1',
        'docs.search@1',
      ],
    });
    // The same connector id the account's connections carry.
    const calendar = list.find((c) => c.slug === 'google_calendar')!;
    const connections = (await (await owner.request('/v1/connections')).json()) as {
      id: string;
      connector_id: string;
    }[];
    expect(connections.find((c) => c.id === calendarId)?.connector_id).toBe(calendar.id);
    expect(setupExample.catalog.map((c) => c.slug)).toContain(calendar.slug);
  },
  'GET /v1/connectors/{slug}': async () => {
    const docs = await body(await owner.request('/v1/connectors/google_docs?limit=2'), 200);
    expectContract('GET /v1/connectors/{slug}', 200, docs);
    expect((docs.templates as { ref: string }[]).map((t) => t.ref)).toEqual([
      'docs.append@1',
      'docs.comment@2',
    ]);
    const rest = await body(
      await owner.request(
        `/v1/connectors/google_docs?limit=2&cursor=${encodeURIComponent(docs.next_cursor as string)}`,
      ),
      200,
    );
    expect((rest.templates as { ref: string }[]).map((t) => t.ref)).toEqual([
      'docs.create@1',
      'docs.replace@1',
    ]);
    const found = await body(await owner.request('/v1/connectors/google_docs?search=COMMENT'), 200);
    expect((found.templates as { ref: string }[]).map((t) => t.ref)).toEqual(['docs.comment@2']);
    expect(await body(await owner.request('/v1/connectors/notion'), 404)).toMatchObject({
      reason: 'connector_not_found',
    });
  },
  'GET /v1/templates/{ref}': async () => {
    const template = await body(await owner.request('/v1/templates/calendar.read@1'), 200);
    expectContract('GET /v1/templates/{ref}', 200, template);
    expect(keys(template)).toEqual(exampleKeys('template'));
    expect(template).toMatchObject({ ref: 'calendar.read@1', slug: 'calendar.read', version: 1 });
    expect(await body(await owner.request('/v1/templates/calendar.read@9'), 404)).toMatchObject({
      reason: 'template_not_found',
    });
    expect((await new Browser(() => app).request('/v1/templates/calendar.read@1')).status).toBe(
      401,
    );
  },
  'POST /v1/connections/start': async () => {
    const start = (value: object) =>
      owner.json('/v1/connections/start', {
        connector_slug: 'google_gmail',
        redirect_uri: `${BASE}/app/connections/callback`,
        ...value,
      });
    const started = await body(await start({}), 200);
    expectContract('POST /v1/connections/start', 200, started);
    expect(started.expires_in).toBe(600);
    const url = new URL(started.authorization_url as string);
    expect(url.searchParams.get('state')).toBe(started.state);
    // Google is asked only for Gmail; what the account allowed before stays.
    expect(url.searchParams.get('scope')).toBe(
      'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
    );
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/v1/connections/google/callback`);
    expect(
      await body(await start({ redirect_uri: 'https://elsewhere.example/callback' }), 422),
    ).toMatchObject({ reason: 'redirect_uri_not_allowed' });
    expect(await body(await start({ connector_slug: 'google_drive' }), 404)).toMatchObject({
      reason: 'connector_not_found',
    });
    expect(
      await body(
        await start({ extra_scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }),
        422,
      ),
    ).toMatchObject({ reason: 'connector_scope_not_allowed' });
  },
  'GET /v1/connections/composio/callback': async () => {
    const begin = async () => {
      const started = await body(
        await owner.json('/v1/connections/start', {
          connector_slug: 'google_docs',
          redirect_uri: `${BASE}/app/connections/callback`,
        }),
        200,
      );
      return started.state as string;
    };
    const cancelled = await owner.request(
      `/v1/connections/google/callback?state=${await begin()}&error=access_denied`,
    );
    expect(cancelled.headers.get('location')).toBe(
      `${BASE}/app/connections/callback?error=access_denied`,
    );
    const back = await owner.request(
      `/v1/connections/google/callback?state=${await begin()}&code=c`,
    );
    expect(back.status).toBe(302);
    const returned = new URL(back.headers.get('location')!);
    expect(returned.origin + returned.pathname).toBe(`${BASE}/app/connections/callback`);
    const sessionUri = returned.searchParams.get('session_uri')!;
    const query = new URLSearchParams({ session_uri: sessionUri });
    const connected = await body(
      await owner.request(`/v1/connections/composio/callback?${query}`),
      200,
    );
    expectContract('GET /v1/connections/composio/callback', 200, connected);
    expect(connected).toMatchObject({
      id: sessionUri,
      connector_slug: 'google_docs',
      external_account_label: 'new@gmail.com',
      status: 'connected',
    });
    // Only the documents were connected.
    expect(Object.keys(await productsOf('new@gmail.com'))).toEqual(['google_docs']);
    // Only its owner can see it.
    expect(
      await body(await member.request(`/v1/connections/composio/callback?${query}`), 422),
    ).toMatchObject({ reason: 'handshake_unknown' });
  },
  'PATCH /v1/connections/{connection_id}': async () => {
    const { ids } = await spare();
    const patch = (value: unknown) =>
      owner.request(`/v1/connections/${ids.google_gmail}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    const shown = await body(await patch({ visible_on_profile: true }), 200);
    expectContract('PATCH /v1/connections/{connection_id}', 200, shown);
    expect(shown).toMatchObject({ id: ids.google_gmail, visible_on_profile: true });
    expect(await body(await patch({ label: 'Mine' }), 422)).toMatchObject({
      reason: 'label_not_editable',
    });
    expect(
      await body(
        await owner.request(`/v1/connections/${crypto.randomUUID()}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        404,
      ),
    ).toMatchObject({ reason: 'connection_not_found' });
  },
  'DELETE /v1/connections/{connection_id}': async () => {
    const { label, ids } = await spare();
    const grant = await ask();
    await body(
      await owner.json(`/v1/requests/${grant}/approve`, {
        guardrails: { before_release: false },
        bindings: CALENDAR,
        connection_ids: [ids.google_calendar],
      }),
      201,
    );
    const done = await body(
      await owner.request(`/v1/connections/${ids.google_calendar}`, { method: 'DELETE' }),
      200,
    );
    expectContract('DELETE /v1/connections/{connection_id}', 200, done);
    expect(done).toMatchObject({ status: 'revoked', grants_revoked: 0, cleanup_pending: false });
    // The permission stays and pauses until the calendar is connected again.
    expect(await body(await owner.request(`/v1/grants/${grant}`), 200)).toMatchObject({
      status: 'active',
      paused_reason: 'disconnected',
      accounts: [{ connection_id: ids.google_calendar, status: 'revoked' }],
    });
    // The holder sees it paused too, as in Envoy, but not which account.
    expect(await body(await member.request(`/v1/grants/${grant}`), 200)).toMatchObject({
      status: 'active',
      paused_reason: 'disconnected',
      accounts: [],
    });
    // Only the calendar is disconnected; it is listed as revoked unless left out.
    const list = (await body(await owner.request('/v1/connections'), 200)) as unknown as {
      id: string;
      status: string;
    }[];
    expect(list.find((c) => c.id === ids.google_calendar)?.status).toBe('revoked');
    expect(list.find((c) => c.id === ids.google_gmail)?.status).toBe('connected');
    const live = (await body(
      await owner.request('/v1/connections?include_revoked=false'),
      200,
    )) as unknown as { id: string; external_account_label: string }[];
    expect(
      new Set(live.filter((c) => c.external_account_label === label).map((c) => c.id)),
    ).toEqual(new Set([ids.google_gmail, ids.google_docs]));
  },
  'POST /v1/connections/{connection_id}/remove': async () => {
    const { label, ids } = await spare();
    const approve = async (connection_ids: string[]) => {
      const id = await ask();
      await body(
        await owner.json(`/v1/requests/${id}/approve`, {
          bindings: CALENDAR,
          connection_ids,
          guardrails: { before_release: false },
        }),
        201,
      );
      return id;
    };
    const both = await approve([calendarId, ids.google_calendar!]);
    const only = await approve([ids.google_calendar!]);
    const done = await body(
      await owner.json(`/v1/connections/${ids.google_calendar}/remove`, {}),
      200,
    );
    expectContract('POST /v1/connections/{connection_id}/remove', 200, done);
    expect(done).toMatchObject({ status: 'removed', grants_revoked: 1, grants_narrowed: 1 });
    expect(await body(await owner.request(`/v1/grants/${both}`), 200)).toMatchObject({
      status: 'active',
      connection_ids: [calendarId],
    });
    // The server ended it, as removing an account does.
    expect(await body(await owner.request(`/v1/grants/${only}`), 200)).toMatchObject({
      status: 'revoked',
      revoked_by: 'system',
      revoke_reason: 'account_removed',
    });
    expect(Object.keys(await productsOf(label)).sort()).toEqual(['google_docs', 'google_gmail']);
  },
  'GET /v1/connections/{connection_id}/permissions': async () => {
    const { ids } = await spare();
    const grant = await granted();
    const offered = await body(
      await owner.request(`/v1/connections/${ids.google_calendar}/permissions`),
      200,
    );
    expectContract('GET /v1/connections/{connection_id}/permissions', 200, offered);
    expect(offered).toContainEqual(
      expect.objectContaining({
        grant_id: grant,
        template_name: 'Read calendar',
        effect: 'read',
        requester: { id: memberId, handle: 'max', display_name: 'Max' },
        accounts: ['owner@gmail.com'],
      }),
    );
    // A calendar permission cannot take the account's email.
    const mail = await body(
      await owner.request(`/v1/connections/${ids.google_gmail}/permissions`),
      200,
    );
    expect(mail).toEqual([]);
  },
  'POST /v1/connections/{connection_id}/permissions': async () => {
    const { ids } = await spare();
    const grant = await granted();
    const path = `/v1/connections/${ids.google_calendar}/permissions`;
    const added = await body(await owner.json(path, { grant_ids: [grant] }), 200);
    expectContract('POST /v1/connections/{connection_id}/permissions', 200, added);
    expect(added).toEqual({ added: [grant], count: 1 });
    expect(await body(await owner.request(`/v1/grants/${grant}`), 200)).toMatchObject({
      connection_ids: [calendarId, ids.google_calendar],
    });
    expect(await body(await owner.json(path, { grant_ids: [grant] }), 422)).toMatchObject({
      reason: 'permission_not_eligible',
    });
  },
  'GET /v1/access-log/days': async () => {
    const response = await owner.request('/v1/access-log/days?days=3&tz=Europe/London');
    expect(response.status).toBe(200);
    expectContract('GET /v1/access-log/days', 200, await response.json());
  },
  'GET /v1/access-log': async () => {
    const grant = await granted();
    const at = (minutes: number) => new Date(Date.UTC(2031, 0, 1, 12, minutes));
    const use = {
      ownerId,
      actor: 'client-1',
      requesterId: memberId,
      permissionId: idOf('permission', grant),
      capability: 'calendar.events',
      connectionId: accountId,
    };
    await harness.storage.system.accessLog.record({
      ...use,
      outcome: 'reconnect_required',
      records: null,
      at: at(0),
    });
    await harness.storage.system.accessLog.record({
      ...use,
      outcome: 'ok',
      records: 2,
      template: 'calendar.read@1',
      bytes: 321,
      latencyMs: 42,
      traceId: 'trace-ok',
      at: at(1),
    });
    const since = encodeURIComponent(at(0).toISOString());
    const response = await owner.request(`/v1/access-log?since=${since}`);
    const rows = (await body(response, 200)) as unknown as Record<string, unknown>[];
    expectContract('GET /v1/access-log', 200, rows);
    expect(keys(rows[0])).toEqual(exampleKeys('access-log'));
    expect(rows).toMatchObject([
      {
        occurred_at: at(1).toISOString(),
        grant_id: grant,
        subject_kind: 'user',
        action: 'query',
        outcome: 'ok',
        denial_reason: null,
        effective_query: 'calendar.events',
        records_returned: 2,
        bytes_returned: 321,
        fields_returned: expect.arrayContaining(['id', 'title', 'time']),
        latency_ms: 42,
        trace_id: 'trace-ok',
        account: 'owner@gmail.com',
        connection_id: calendarId,
        connector_slug: 'google_calendar',
        credential_id: null,
        owner_user_id: ownerId,
        requester: { id: memberId, display_name: 'Max' },
        share_link_id: null,
      },
      { outcome: 'grant_inactive', denial_reason: 'reconnect_required', records_returned: 0 },
    ]);

    // The requester sees their own reads, but not which of the owner's accounts answered.
    const theirs = await body(
      await member.request(`/v1/access-log?role=requester&since=${since}`),
      200,
    );
    expect(theirs).toMatchObject([
      { account: null, connection_id: null, trace_id: 'trace-ok' },
      { account: null, connection_id: null, outcome: 'grant_inactive' },
    ]);

    const filtered = (path: string) =>
      owner
        .request(`/v1/access-log?since=${since}&${path}`)
        .then((r) => body(r, 200))
        .then((list) => (list as unknown as unknown[]).length);
    expect(await filtered('outcome=ok')).toBe(1);
    expect(await filtered('outcome=grant_inactive')).toBe(1);
    expect(await filtered('outcome=denied_policy')).toBe(0);
    expect(await filtered(`counterpart=${memberId}`)).toBe(2);
    expect(await filtered(`grant_id=${grant}`)).toBe(2);
    expect(await filtered(`connection_id=${calendarId}`)).toBe(2);
    const gmail = (await productsOf('owner@gmail.com')).google_gmail!;
    expect(await filtered(`connection_id=${gmail}`)).toBe(0);

    // Newest first, one at a time, continued with the cursor.
    const first = await owner.request(`/v1/access-log?since=${since}&limit=1`);
    const cursor = first.headers.get('x-next-cursor');
    expect(cursor).toBeTruthy();
    const second = await body(
      await owner.request(`/v1/access-log?since=${since}&limit=1&cursor=${cursor}`),
      200,
    );
    expect(second).toMatchObject([{ outcome: 'grant_inactive' }]);
    expect(
      await body(await owner.request(`/v1/access-log?limit=1&cursor=${cursor}`), 400),
    ).toMatchObject({ reason: 'cursor_mismatch' });
    expect(
      await body(
        await member.request(`/v1/access-log?role=requester&connection_id=${calendarId}`),
        422,
      ),
    ).toMatchObject({ reason: 'connection_id_owner_only' });
    expect((await app.request(`${BASE}/v1/access-log`)).status).toBe(401);
  },
  'GET /v1/grants/{grant_id}/access-log': async () => {
    const grant = await granted();
    await harness.storage.system.accessLog.record({
      ownerId,
      actor: 'client-1',
      requesterId: memberId,
      permissionId: idOf('permission', grant),
      capability: 'calendar.events',
      connectionId: accountId,
      outcome: 'ok',
      records: 1,
    });
    // What a use was and the parts it returned are served as recorded.
    await harness.storage.system.accessLog.record({
      ownerId,
      actor: 'client-1',
      requesterId: memberId,
      permissionId: idOf('permission', grant),
      capability: 'calendar.events',
      connectionId: accountId,
      outcome: 'ok',
      records: 1,
      action: 'download',
      fields: ['attachment'],
      at: new Date(Date.now() + 60_000),
    });
    for (const browser of [owner, member]) {
      const rows = await body(await browser.request(`/v1/grants/${grant}/access-log`), 200);
      expectContract('GET /v1/grants/{grant_id}/access-log', 200, rows);
      expect(rows).toMatchObject([
        { grant_id: grant, outcome: 'ok', action: 'download', fields_returned: ['attachment'] },
        { grant_id: grant, outcome: 'ok', action: 'query', caller_params: {} },
      ]);
    }
    expect(
      await body(await owner.request(`/v1/grants/${crypto.randomUUID()}/access-log`), 404),
    ).toMatchObject({ reason: 'grant_not_found' });
  },
  'GET /v1/credentials': async () => {
    const response = await owner.request('/v1/credentials?include_revoked=false');
    expect(response.status).toBe(200);
    expectContract('GET /v1/credentials', 200, await response.json());
  },
  'PATCH /v1/me': async () => {
    const response = await owner.request('/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ display_name: 'Ada', timezone: 'Europe/Paris', handle: 'ada' }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expectContract('PATCH /v1/me', 200, body);
    expect(body).toMatchObject({ handle: 'ada', handle_confirmed: true });
  },
  'DELETE /v1/me': async () => {
    const page = await owner.json('/v1/admin/invites', {
      email: 'leaving@example.com',
      role: 'member',
    });
    const link = await linkOf(page);
    const leaving = new Browser(() => app);
    await leaving.json('/v1/invites/accept', {
      token: link.split('/').at(-1),
      name: 'Lee',
      password: 'leaving-password-1',
    });
    await leaving.signIn('leaving@example.com', 'leaving-password-1');
    const response = await leaving.request('/v1/me', { method: 'DELETE' });
    expect(response.status).toBe(202);
    expectContract('DELETE /v1/me', 202, await response.json());
  },
};

describe('served operations', () => {
  for (const [operation, run] of Object.entries(CASES)) test(operation, run);
});

describe('shared behavior', () => {
  test('failures come in the error envelope with the trace id', async () => {
    const response = await new Browser(() => app).request('/v1/me', {
      headers: { 'x-trace-id': 'trace-from-the-app' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('x-trace-id')).toBe('trace-from-the-app');
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(await response.json()).toEqual({
      error: 'unauthenticated',
      reason: 'no_credentials',
      message: 'Authentication failed',
      trace_id: 'trace-from-the-app',
    });

    const missing = await owner.request('/v1/nothing-here');
    expect(missing.status).toBe(404);
    const body = (await missing.json()) as Record<string, string>;
    expect(body).toMatchObject({ error: 'not_found', reason: 'not_found' });
    expect(body.trace_id).toBe(missing.headers.get('x-trace-id'));
    expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  test('answers are not cached and send no referrer', async () => {
    const response = await owner.request('/v1/me');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test('a trace id that is not plain text is replaced', async () => {
    const response = await owner.request('/v1/me', { headers: { 'x-trace-id': 'a b<c>' } });
    expect(response.headers.get('x-trace-id')).toMatch(/^[0-9a-f]{32}$/);
  });

  test('/health answers without the database', async () => {
    const response = await new Browser(() => app).request('/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok' });
  });
});

describe('a write waiting with its request', () => {
  test('its owner reads the first write approving runs; the asker does not', async () => {
    await heldWrite({ pending: true, purpose: 'Lunch to approve' });
    const find = async (browser: Browser, role: string) =>
      (
        (await body(
          await browser.request(`/v1/requests?role=${role}&status=pending&limit=100`),
          200,
        )) as unknown as Record<string, unknown>[]
      ).find((r) => r.purpose === 'Lunch to approve')!;
    const mine = await find(owner, 'owner');
    expectContract('GET /v1/requests', 200, [mine]);
    expect(mine.params).toEqual({});
    expect(mine.first_write).toEqual({
      title: 'Lunch',
      from: '2030-01-02T12:00:00Z',
      to: '2030-01-02T13:00:00Z',
    });
    expect(await body(await owner.request(`/v1/requests/${String(mine.id)}`), 200)).toMatchObject({
      first_write: mine.first_write,
    });
    expect(await find(member, 'requester')).not.toHaveProperty('first_write');
  });
});

describe("requests and grants refuse with the contract's codes", () => {
  test('an approved request answers 410 with its grant, to either party only', async () => {
    const id = await granted();
    for (const browser of [owner, member]) {
      const gone = await body(await browser.request(`/v1/requests/${id}`), 410);
      expect(gone).toMatchObject({
        error: 'gone',
        reason: 'request_approved',
        details: { grant_id: id, status: 'active', self: false },
      });
    }
    const stranger = new Browser(() => app);
    expect((await stranger.request(`/v1/requests/${id}`)).status).toBe(401);
    expect(await body(await owner.request('/v1/requests/nope'), 404)).toMatchObject({
      reason: 'request_not_found',
    });
  });

  test("an attachment's download page posts the link's token, and only a real one downloads", async () => {
    const page = await owner.request('/v1/attachment-download');
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = page.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([0-9a-f]+)'/.exec(csp)![1];
    expect(await page.text()).toContain(`<script nonce="${nonce}">`);
    const post = (token: string) =>
      app.request(`/v1/attachment-download/${crypto.randomUUID()}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://localhost',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams({ token }),
      });
    for (const token of ['', 'v1.forged.token', 'x'.repeat(70_000)])
      expect(await body(await post(token), 403)).toMatchObject({ reason: 'download_invalid' });
  });

  test('the owner lets attachments be downloaded only where records have them', async () => {
    const calendar = await ask();
    expect(
      await body(
        await owner.json(`/v1/requests/${calendar}/approve`, {
          guardrails: { before_release: false },
          bindings: CALENDAR,
          connection_ids: [calendarId],
          attachment_downloads: true,
        }),
        422,
      ),
    ).toMatchObject({ reason: 'attachment_downloads_require_email_attachments' });
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId,
        holderId: memberId,
        capability: 'email.search',
        terms: { inputs: { query: 'from:school' } },
        termsKey: crypto.randomUUID(),
        purpose: 'Read the school newsletter',
        requestedBy: null,
        requestExpiresAt: new Date(Date.now() + 86_400_000),
        askedUntil: null,
      },
      new Date(),
    );
    const gmailId = (await productsOf('owner@gmail.com')).google_gmail!;
    // Nor from email whose attachments the owner leaves out.
    expect(
      await body(
        await owner.json(`/v1/requests/${permission.id}/approve`, {
          guardrails: { before_release: false },
          connection_ids: [gmailId],
          returned_fields: ['subject', 'from'],
          attachment_downloads: true,
        }),
        422,
      ),
    ).toMatchObject({ reason: 'attachment_downloads_require_email_attachments' });
    expect(
      await body(
        await owner.json(`/v1/requests/${permission.id}/approve`, {
          guardrails: { before_release: false },
          connection_ids: [gmailId],
          attachment_downloads: true,
        }),
        201,
      ),
    ).toMatchObject({ attachment_downloads: true });
    expect((await harness.storage.system.permissions.get(permission.id))?.terms).toEqual({
      inputs: { query: 'from:school' },
      attachment_downloads: true,
    });
    expect(await body(await member.request(`/v1/grants/${permission.id}`), 200)).toMatchObject({
      attachment_downloads: true,
    });
  });

  test('approving a calendar read chooses no calendar: it covers every one (D242)', async () => {
    const id = await ask();
    await body(
      await owner.json(`/v1/requests/${id}/approve`, {
        connection_ids: [calendarId],
        guardrails: { before_release: false },
      }),
      201,
    );
    expect(
      (await harness.storage.system.permissions.get(idOf('permission', id)))!.terms,
    ).not.toHaveProperty('bindings');
  });

  test("approving added events needs the owner's choice of calendar, in `bindings`", async () => {
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId,
        holderId: memberId,
        capability: 'calendar.write',
        terms: { scope: { from: null, to: null } },
        termsKey: crypto.randomUUID(),
        purpose: 'Book lunch',
        requestedBy: null,
        requestExpiresAt: new Date(Date.now() + 86_400_000),
        askedUntil: null,
      },
      new Date(),
    );
    const id = permission.id;
    const CALENDAR = { calendars: ['primary'], send_updates: 'none' };
    const approve = (extra: Record<string, unknown>) =>
      owner.json(`/v1/requests/${id}/approve`, {
        connection_ids: [calendarId],
        guardrails: { before_release: false },
        ...extra,
      });
    expect(await body(await approve({}), 422)).toMatchObject({
      reason: 'owner_binding_required',
    });
    expect(
      await body(await approve({ bindings: { ...CALENDAR, color: 'red' } }), 422),
    ).toMatchObject({ reason: 'owner_binding_required' });
    expect(
      await body(await approve({ bindings: { ...CALENDAR, calendars: ['a\u0007b'] } }), 422),
    ).toMatchObject({
      reason: 'calendar_invalid',
    });
    expect(
      await body(
        await approve({
          bindings: CALENDAR,
          account_bindings: { [crypto.randomUUID()]: CALENDAR },
        }),
        422,
      ),
    ).toMatchObject({ reason: 'account_bindings_invalid' });
    // The apps name the account by the connection they show for its calendar.
    await body(
      await approve({
        bindings: CALENDAR,
        account_bindings: {
          [calendarId]: { calendars: ['team@group.calendar.google.com'], send_updates: 'none' },
        },
      }),
      201,
    );
    expect(
      (await harness.storage.system.permissions.get(idOf('permission', id)))!.terms,
    ).toMatchObject({
      bindings: CALENDAR,
      account_bindings: {
        [accountId]: { calendars: ['team@group.calendar.google.com'], send_updates: 'none' },
      },
    });
  });

  test('only the owner decides, once, and names the accounts', async () => {
    const id = await ask();
    expect(
      await body(
        await member.json(`/v1/requests/${id}/approve`, { connection_ids: [accountId] }),
        404,
      ),
    ).toMatchObject({ reason: 'request_not_found' });
    expect(await body(await owner.json(`/v1/requests/${id}/approve`, {}), 422)).toMatchObject({
      reason: 'account_choice_required',
    });
    expect(
      await body(
        await owner.json(`/v1/requests/${id}/approve`, {
          guardrails: { before_release: false },
          bindings: CALENDAR,
          connection_ids: ['other'],
        }),
        404,
      ),
    ).toMatchObject({ reason: 'connector_not_found' });
    expect(
      await body(
        await owner.json(`/v1/requests/${id}/approve`, {
          guardrails: { before_release: false },
          bindings: CALENDAR,
          connection_id: accountId,
          expiry: { mode: 'until', until: '2020-01-01T00:00:00Z' },
        }),
        422,
      ),
    ).toMatchObject({ reason: 'expiry_invalid' });
    expect(
      await body(
        await owner.json(`/v1/requests/${id}/approve`, {
          guardrails: { before_release: false },
          bindings: CALENDAR,
          connection_id: accountId,
          extra: 1,
        }),
        422,
      ),
    ).toMatchObject({ reason: 'schema_validation_failed' });
    await body(await owner.json(`/v1/requests/${id}/deny`, {}), 200);
    expect(await body(await owner.json(`/v1/requests/${id}/deny`, {}), 409)).toMatchObject({
      reason: 'request_already_decided',
    });
    expect(await body(await member.json(`/v1/requests/${id}/withdraw`, {}), 409)).toMatchObject({
      reason: 'request_already_decided',
    });
  });

  test("the owner's approval is exact, names its one check, and needs live accounts", async () => {
    const id = await ask();
    const approve = (extra: Record<string, unknown>) =>
      owner.json(`/v1/requests/${id}/approve`, {
        bindings: CALENDAR,
        connection_ids: [calendarId],
        ...extra,
      });
    for (const guardrails of [
      undefined,
      {},
      { before_mutation: false },
      { before_release: 'no' },
      { before_release: false, before_mutation: false },
    ])
      expect(await body(await approve({ guardrails }), 422)).toMatchObject({
        reason: 'guardrail_choice_required',
      });
    const guardrails = { before_release: false };
    for (const open of [{ narrowable_params: ['query'] }, { data_window: { days: 7 } }])
      expect(await body(await approve({ guardrails, ...open }), 422)).toMatchObject({
        reason: 'exact_inputs_required',
      });
    const label = `${crypto.randomUUID().slice(0, 8)}@gmail.com`;
    const stale = await harness.storage.system.connections.save({
      ownerId,
      connector: 'google',
      subject: label,
      label,
      scopes: [],
      accessToken: 'sealed',
      refreshToken: null,
      expiresAt: null,
    });
    await harness.storage.system.connections.setStatus(stale.id, 'reconnect_required');
    expect(
      await body(
        await approve({ guardrails, connection_ids: [(await productsOf(label)).google_calendar] }),
        409,
      ),
    ).toMatchObject({ reason: 'connector_reauth_required' });
    await body(await approve({ guardrails }), 201);
  });

  test('a request is not a grant, and an ended grant cannot be revoked', async () => {
    const id = await ask();
    expect(await body(await owner.request(`/v1/grants/${id}`), 404)).toMatchObject({
      reason: 'grant_not_found',
    });
    expect(await body(await member.json(`/v1/grants/${id}/revoke`, {}), 404)).toMatchObject({
      reason: 'grant_not_found',
    });
    const once = await ask();
    await body(
      await owner.json(`/v1/requests/${once}/approve`, {
        guardrails: { before_release: false },
        bindings: CALENDAR,
        connection_id: accountId,
        expiry: { mode: 'once' },
      }),
      201,
    );
    await harness.storage.system.permissions.use(idOf('permission', once), new Date());
    expect(await body(await owner.request(`/v1/grants/${once}`), 200)).toMatchObject({
      status: 'expired',
      once: true,
    });
    expect(await body(await owner.json(`/v1/grants/${once}/revoke`, {}), 409)).toMatchObject({
      reason: 'grant_expired',
    });
  });

  test("only the owner changes a live grant's accounts, keeping at least one", async () => {
    const id = await granted();
    const path = `/v1/grants/${id}/accounts`;
    expect(
      await body(await put(path, { connection_ids: [calendarId] }, member), 404),
    ).toMatchObject({ reason: 'grant_not_found' });
    expect(await body(await put(path, { connection_ids: [] }), 422)).toMatchObject({
      reason: 'account_choice_required',
    });
    expect(await body(await put(path, {}), 422)).toMatchObject({
      reason: 'schema_validation_failed',
    });
    // The account's email cannot serve a calendar permission.
    const mail = (await productsOf('owner@gmail.com')).google_gmail!;
    expect(await body(await put(path, { connection_ids: [mail] }), 404)).toMatchObject({
      reason: 'connector_not_found',
    });
    expect(
      await body(
        await put(`/v1/grants/${await ask()}/accounts`, { connection_ids: [calendarId] }),
        404,
      ),
    ).toMatchObject({
      reason: 'grant_not_found',
    });
    await body(await owner.json(`/v1/grants/${id}/revoke`, {}), 200);
    expect(await body(await put(path, { connection_ids: [calendarId] }), 409)).toMatchObject({
      reason: 'permission_inactive',
    });
  });

  test('an account a grant no longer covers takes what waits for a check on it', async () => {
    const other = await spare();
    const otherId = (await harness.storage.system.connections.list(ownerId))!.find(
      (c) => c.label === other.label,
    )!.id;
    // Reads held for the owner's check, one from each account.
    const id = await granted();
    await body(
      await put(`/v1/grants/${id}/accounts`, {
        connection_ids: [calendarId, other.ids.google_calendar],
      }),
      200,
    );
    const heldRead = async (connectionId: string) =>
      (
        await harness.storage.system.executions.create(
          {
            ownerId,
            holderId: memberId,
            clientId: 'client-1',
            permissionId: idOf('permission', id),
            capability: 'calendar.events',
            fingerprint: crypto.randomUUID(),
            parentId: null,
            recordIndex: null,
            kept: {
              input: {},
              parts: [
                {
                  connectionId: idOf('connection', connectionId),
                  ids: ['e-1'],
                  full: [],
                  details: [null],
                  cursor: null,
                  digest: 'd',
                },
              ],
              skipped: [],
              order: [[0, 0]],
            },
            review: 'pending',
            reviewerId: ownerId,
            expiresAt: new Date(Date.now() + 600_000),
          },
          new Date(),
        )
      ).execution.id;
    const fromOther = await heldRead(otherId);
    const fromFirst = await heldRead(accountId);
    await body(await put(`/v1/grants/${id}/accounts`, { connection_ids: [calendarId] }), 200);
    expect(await harness.storage.system.executions.get(fromOther)).toMatchObject({ kept: null });
    expect(await harness.storage.system.executions.get(fromFirst)).toMatchObject({
      review: 'pending',
    });
    // Writes held for the owner: the one for that account, and one that named none.
    const connectionIds = [accountId, otherId];
    const named = await heldWrite({ connectionIds, account: other.label });
    const first = await heldWrite({ connectionIds, account: 'owner@gmail.com' });
    const unnamed = await heldWrite({ connectionIds });
    for (const write of [named, first, unnamed]) {
      const grant = (await harness.storage.system.actions.get(idOf('action', write)))!.permissionId;
      await body(await put(`/v1/grants/${grant}/accounts`, { connection_ids: [accountId] }), 200);
    }
    expect(await harness.storage.system.actions.get(idOf('action', named))).toMatchObject({
      status: 'expired',
    });
    expect(await harness.storage.system.actions.input(idOf('action', named))).toBeNull();
    expect(await harness.storage.system.actions.get(idOf('action', first))).toMatchObject({
      status: 'pending_review',
    });
    expect(await harness.storage.system.actions.get(idOf('action', unnamed))).toMatchObject({
      status: 'expired',
    });
  });

  test('the owner shares fewer parts of a live read, and what waits for a check expires', async () => {
    const id = await granted();
    const path = `/v1/grants/${id}`;
    const held = await harness.storage.system.executions.create(
      {
        ownerId,
        holderId: memberId,
        clientId: 'client-1',
        permissionId: idOf('permission', id),
        capability: 'calendar.events',
        fingerprint: crypto.randomUUID(),
        parentId: null,
        recordIndex: null,
        kept: {
          input: {},
          parts: [
            {
              connectionId: accountId,
              ids: ['e-1'],
              full: [],
              details: [null],
              cursor: null,
              digest: 'd',
            },
          ],
          skipped: [],
          order: [[0, 0]],
        },
        review: 'pending',
        reviewerId: ownerId,
        expiresAt: new Date(Date.now() + 600_000),
      },
      new Date(),
    );
    // Fewer of the parts it shares, and at least one.
    for (const returned_fields of [
      [],
      ['id', 'title', 'nope'],
      ['id', 'title', 'time', 'status', 'description', 'location', 'attendees', 'meeting_url'],
    ])
      expect(await body(await patch(path, { returned_fields }), 422)).toMatchObject({
        reason: 'fields_not_narrower',
      });
    expect(
      await body(await patch(path, { returned_fields: ['time', 'title', 'id'] }), 200),
    ).toMatchObject({ returned_fields: ['id', 'title', 'time'] });
    expect(
      (await harness.storage.system.permissions.get(idOf('permission', id)))!.terms.returned_fields,
    ).toEqual(['id', 'title', 'time']);
    expect(await harness.storage.system.executions.get(held.execution.id)).toMatchObject({
      kept: null,
    });
    expect(
      await body(await patch(path, { returned_fields: ['id', 'title', 'time'] }), 422),
    ).toMatchObject({ reason: 'fields_not_narrower' });
    const [event] = await harness.storage.system.audit.list({
      subjectId: id,
      action: 'permission.narrowed',
      limit: 1,
    });
    expect(event).toMatchObject({
      before: {
        returned_fields: [
          'id',
          'title',
          'time',
          'status',
          'description',
          'location',
          'attendees',
          'meeting_url',
        ],
      },
      after: { returned_fields: ['id', 'title', 'time'] },
    });
  });

  test('only the owner makes a live grant less, and only an earlier end applies', async () => {
    const id = await granted();
    const path = `/v1/grants/${id}`;
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    expect(await body(await patch(path, { valid_until: soon }, member), 403)).toMatchObject({
      reason: 'grant_not_editable',
    });
    expect(await body(await patch(path, { returned_fields: ['summary'] }), 422)).toMatchObject({
      reason: 'fields_not_narrower',
    });
    // Only on, and once.
    expect(await body(await patch(path, { review: false }), 422)).toMatchObject({
      reason: 'review_not_available',
    });
    await body(await patch(path, { review: true }), 200);
    expect(await body(await patch(path, { review: true }), 422)).toMatchObject({
      reason: 'review_not_available',
    });
    expect(
      await body(await patch(path, { valid_until: soon.replace('Z', '') }), 422),
    ).toMatchObject({ reason: 'timezone_required' });
    expect(await body(await patch(path, { valid_until: 'soon' }), 422)).toMatchObject({
      reason: 'schema_validation_failed',
    });
    for (const when of [new Date(Date.now() - 1000), new Date(Date.now() + 365 * 86_400_000)])
      expect(await body(await patch(path, { valid_until: when.toISOString() }), 422)).toMatchObject(
        { reason: 'end_not_sooner' },
      );
    expect(await body(await patch(`/v1/grants/${await ask()}`, {}), 404)).toMatchObject({
      reason: 'grant_not_found',
    });
    // A write's parts are its receipt.
    const write = (await harness.storage.system.actions.get(idOf('action', await heldWrite())))!
      .permissionId;
    expect(
      await body(await patch(`/v1/grants/${write}`, { returned_fields: ['id'] }), 422),
    ).toMatchObject({ reason: 'fields_not_narrowable' });
    await body(await owner.json(`${path}/revoke`, {}), 200);
    expect(await body(await patch(path, { valid_until: soon }), 409)).toMatchObject({
      reason: 'grant_not_editable',
    });
  });

  test('only the holder asks for longer, once at a time', async () => {
    const id = await granted();
    const path = `/v1/grants/${id}/extend`;
    expect(await body(await owner.json(path, { validity_days: 60 }), 409)).toMatchObject({
      reason: 'grant_not_extendable',
    });
    expect(await body(await member.json(path, { validity_days: 0 }), 422)).toMatchObject({
      reason: 'schema_validation_failed',
    });
    const asked = await body(await member.json(path, { validity_days: 60 }), 201);
    expect(await body(await member.json(path, { validity_days: 60 }), 409)).toMatchObject({
      reason: 'extension_pending',
      details: { request_id: asked.id },
    });
    expect(
      await body(await member.json(`/v1/grants/${await ask()}/extend`, { validity_days: 60 }), 404),
    ).toMatchObject({ reason: 'grant_not_found' });
    // A write cannot be asked for again: approving would send its first message again.
    const write = (await harness.storage.system.actions.get(idOf('action', await heldWrite())))!
      .permissionId;
    expect(
      await body(await member.json(`/v1/grants/${write}/extend`, { validity_days: 60 }), 409),
    ).toMatchObject({ reason: 'grant_not_extendable' });
  });

  test('only the holder reaches their own assistants on a permission they hold', async () => {
    const id = await granted();
    const { credentialId } = await assistant();
    const path = `/v1/grants/${id}/assistants/${credentialId}`;
    expect(await body(await put(path, { state: 'blocked' }), 404)).toMatchObject({
      reason: 'grant_not_found',
    });
    expect(
      await body(
        await put(`/v1/grants/${await ask()}/assistants/${credentialId}`, { state: 'ask' }, member),
        404,
      ),
    ).toMatchObject({ reason: 'grant_not_found' });
    expect(
      await body(
        await put(`/v1/grants/${id}/assistants/${crypto.randomUUID()}`, { state: 'ask' }, member),
        404,
      ),
    ).toMatchObject({ reason: 'credential_not_found' });
    // What others share has no agent settings (D263).
    expect(await body(await put(path, { state: 'ask' }, member), 410)).toMatchObject({
      reason: 'agent_settings_removed',
    });
  });

  test('your own permission: its accounts follow each assistant, which you limit to some', async () => {
    const now = new Date();
    const { permission } = await harness.storage.system.permissions.request(
      {
        ownerId,
        holderId: ownerId,
        capability: 'calendar.events',
        terms: { scope: { from: null, to: null, titles: true } },
        termsKey: crypto.randomUUID(),
        purpose: 'See your calendar events',
        requestedBy: null,
        requestExpiresAt: new Date(now.getTime() + 86_400_000),
        askedUntil: null,
      },
      now,
    );
    await harness.storage.system.permissions.approve(
      permission.id,
      ownerId,
      { once: false, validUntil: null, connectionIds: [accountId] },
      now,
    );
    expect(
      await body(
        await put(`/v1/grants/${permission.id}/accounts`, { connection_ids: [calendarId] }),
        422,
      ),
    ).toMatchObject({ reason: 'own_agent_accounts_follow_settings' });
    const { credentialId } = await assistant('Claude', { userId: ownerId, browser: owner });
    // Set per account and kind of data now (D187), never on the permission.
    expect(
      await body(
        await put(`/v1/grants/${permission.id}/assistants/${credentialId}`, { state: 'blocked' }),
        422,
      ),
    ).toMatchObject({
      reason: 'own_agent_access_per_resource',
      details: { data_access: `/v1/credentials/${credentialId}/data-access` },
    });
    const other = await spare();
    const otherAccount = (await harness.storage.system.connections.list(ownerId)).find(
      (a) => a.label === other.label,
    )!;
    await harness.storage.system.permissions.addConnection(
      permission.id,
      ownerId,
      otherAccount.id,
      now,
    );
    // The owner lets all their agents read both accounts (every tool asks by default, D289).
    await allowReads(owner);
    const access = `/v1/credentials/${credentialId}/data-access`;
    const listed = await body(await owner.request(access), 200);
    expect(listed.own).toContainEqual({
      connection_id: calendarId,
      kind: 'calendar',
      kind_name: 'Calendar',
      label: 'Calendar · owner@gmail.com',
      account: 'owner@gmail.com',
      connector_slug: 'google_calendar',
      state: 'allowed',
      last_used_at: null,
    });
    // Blocked on one account, by the id the apps know it by: the permission reads the other only.
    expect(
      await body(await put(`${access}/own/${calendarId}/calendar`, { state: 'blocked' }), 200),
    ).toMatchObject({ connection_id: calendarId, state: 'blocked' });
    expect(
      (await body(await owner.request(`/v1/grants/${permission.id}`), 200)).assistants,
    ).toContainEqual(
      expect.objectContaining({
        credential_id: credentialId,
        state: 'allowed',
        connection_ids: [other.ids.google_calendar],
      }),
    );
    expect(
      await body(await owner.request(`/v1/credentials/${credentialId}/limits`), 200),
    ).toContainEqual(
      expect.objectContaining({
        grant_id: permission.id,
        state: 'allowed',
        accounts: [other.label],
      }),
    );
    // Ask me first on the other, by the account's own id and the kind.
    await body(await put(`${access}/own/${otherAccount.id}/calendar`, { state: 'ask' }), 200);
    expect(
      (await body(await owner.request(`/v1/grants/${permission.id}`), 200)).assistants,
    ).toContainEqual(expect.objectContaining({ credential_id: credentialId, state: 'ask' }));
    expect(
      ((await body(await owner.request(access), 200)).own as { state: string }[]).filter(
        (o) => o.state !== 'allowed',
      ),
    ).toHaveLength(2);
    // Allowed again is the default.
    await body(await put(`${access}/own/${calendarId}/calendar`, { state: 'allowed' }), 200);
    await body(await put(`${access}/own/${otherAccount.id}/calendar`, { state: 'allowed' }), 200);
    expect(
      (await body(await owner.request(`/v1/grants/${permission.id}`), 200)).assistants,
    ).toContainEqual(
      expect.objectContaining({
        credential_id: credentialId,
        state: 'allowed',
        connection_ids: null,
      }),
    );
    // Refused: an account or kind you have not got, a state there is not, someone else's agent.
    expect(
      await body(await put(`${access}/own/${crypto.randomUUID()}/calendar`, { state: 'ask' }), 404),
    ).toMatchObject({ reason: 'connector_not_found' });
    expect(
      await body(await put(`${access}/own/${calendarId}/email`, { state: 'ask' }), 404),
    ).toMatchObject({ reason: 'connector_not_found' });
    expect(
      await body(await put(`${access}/own/${calendarId}/calendar`, { state: 'never' }), 422),
    ).toMatchObject({ reason: 'schema_validation_failed' });
    expect(
      await body(await put(`${access}/own/${calendarId}/calendar`, { state: 'ask' }, member), 404),
    ).toMatchObject({ reason: 'credential_not_found' });
    expect(await body(await member.request(access), 404)).toMatchObject({
      reason: 'credential_not_found',
    });
    // Only a person signed in: never anyone else.
    expect((await new Browser(() => app).request(access)).status).toBe(401);
  });

  test('each tool on each account: for all agents on the connection, and per agent (D263)', async () => {
    const tools = async () =>
      (
        (await body(await owner.request('/v1/connections'), 200)) as unknown as {
          id: string;
          tools: Record<string, unknown>[];
        }[]
      ).find((c) => c.id === calendarId)!.tools;
    // The test before allowed the reads; Ask each time takes those settings off.
    for (const tool of await tools())
      if (tool.effect === 'read')
        await body(
          await put(`/v1/connections/${calendarId}/tools/${encodeURIComponent(String(tool.id))}`, {
            state: 'ask',
          }),
          200,
        );
    // Each tool the calendar has, with the built-in default: Ask each time (D289).
    expect(await tools()).toEqual(
      expect.arrayContaining([
        {
          id: 'calendar.events',
          label: 'See busy times',
          effect: 'read',
          state: 'ask',
          default: true,
          choices: ['allowed', 'ask', 'blocked'],
        },
        {
          id: 'calendar.events:details',
          label: 'Read event details',
          effect: 'read',
          state: 'ask',
          default: true,
          choices: ['allowed', 'ask', 'blocked'],
        },
        expect.objectContaining({ effect: 'write', state: 'ask', default: true }),
      ]),
    );
    const details = encodeURIComponent('calendar.events:details');
    const set = await body(
      await put(`/v1/connections/${calendarId}/tools/${details}`, { state: 'allowed' }),
      200,
    );
    expect(
      (set.tools as Record<string, unknown>[]).find((t) => t.id === 'calendar.events:details'),
    ).toMatchObject({ state: 'allowed', default: false });
    // Ask each time is the built-in default, so setting it keeps nothing.
    const asks = await body(
      await put(`/v1/connections/${calendarId}/tools/${details}`, { state: 'ask' }),
      200,
    );
    expect(
      (asks.tools as Record<string, unknown>[]).find((t) => t.id === 'calendar.events:details'),
    ).toMatchObject({ state: 'ask', default: true });
    expect(
      await body(
        await put(`/v1/connections/${calendarId}/tools/email.send`, { state: 'ask' }),
        404,
      ),
    ).toMatchObject({ reason: 'tool_not_found' });
    expect(
      await body(
        await put(`/v1/connections/${calendarId}/tools/${details}`, { state: 'maybe' }),
        422,
      ),
    ).toMatchObject({ reason: 'schema_validation_failed' });
    // Someone else's connection is not found.
    expect(
      await body(
        await put(`/v1/connections/${calendarId}/tools/${details}`, { state: 'blocked' }, member),
        404,
      ),
    ).toMatchObject({ reason: 'connection_not_found' });

    // One agent: every account, its kinds inside, each tool as it has it.
    const { credentialId } = await assistant('Claude', { userId: ownerId, browser: owner });
    const agent = `/v1/credentials/${credentialId}/tools`;
    const listed = (await body(await owner.request(agent), 200)) as unknown as {
      accounts: { account: string; provider: string; kinds: Record<string, unknown>[] }[];
    };
    const account = listed.accounts.find((a) => a.account === 'owner@gmail.com')!;
    expect(account.provider).toBe('Google');
    const calendar = account.kinds.find((k) => k.connection_id === calendarId)!;
    expect(calendar).toMatchObject({ kind: 'calendar', kind_name: 'Calendar' });
    expect(calendar.tools).toContainEqual({
      id: 'calendar.events:details',
      label: 'Read event details',
      effect: 'read',
      state: 'ask',
      default_state: 'ask',
      override: false,
      choices: ['allowed', 'ask', 'blocked'],
    });
    // Its own setting wins over the one for all agents, and null takes it off.
    const own = await body(
      await put(`${agent}/${calendarId}/${details}`, { state: 'allowed' }),
      200,
    );
    expect(
      (own.tools as Record<string, unknown>[]).find((t) => t.id === 'calendar.events:details'),
    ).toMatchObject({ state: 'allowed', default_state: 'ask', override: true });
    const back = await body(await put(`${agent}/${calendarId}/${details}`, { state: null }), 200);
    expect(
      (back.tools as Record<string, unknown>[]).find((t) => t.id === 'calendar.events:details'),
    ).toMatchObject({ state: 'ask', override: false });
    expect(await body(await member.request(agent), 404)).toMatchObject({
      reason: 'credential_not_found',
    });
    expect(
      await body(await put(`${agent}/${crypto.randomUUID()}/${details}`, { state: 'ask' }), 404),
    ).toMatchObject({ reason: 'connector_not_found' });
    // Null is what the apps before D289 send for their built-in default:
    // Allowed for a read, Ask each time for a write.
    await body(await put(`/v1/connections/${calendarId}/tools/${details}`, { state: null }), 200);
    await body(
      await put(`/v1/connections/${calendarId}/tools/calendar.write`, { state: null }),
      200,
    );
    expect((await tools()).find((t) => t.id === 'calendar.events:details')).toMatchObject({
      state: 'allowed',
      default: false,
    });
    expect((await tools()).find((t) => t.id === 'calendar.write')).toMatchObject({
      state: 'ask',
      default: true,
    });
    // Ask each time takes the setting off, back to the built-in default.
    await body(await put(`/v1/connections/${calendarId}/tools/${details}`, { state: 'ask' }), 200);
    expect((await tools()).find((t) => t.id === 'calendar.events:details')).toMatchObject({
      state: 'ask',
      default: true,
    });
  });

  test("what someone shares has no agent settings, and older apps' routes for them say so (D263)", async () => {
    const id = await granted();
    const { credentialId } = await assistant();
    const access = `/v1/credentials/${credentialId}/data-access`;
    expect((await body(await member.request(access), 200)).shared).toEqual([]);
    expect(
      await body(
        await put(`/v1/grants/${id}/assistants/${credentialId}`, { state: 'blocked' }, member),
        410,
      ),
    ).toMatchObject({ reason: 'agent_settings_removed' });
    expect(
      await body(await put(`${access}/shared/${ownerId}/calendar`, { state: 'ask' }, member), 410),
    ).toMatchObject({ reason: 'agent_settings_removed' });
    // The permission lists the agent as Allowed: the permission alone decides.
    expect((await body(await member.request(`/v1/grants/${id}`), 200)).assistants).toContainEqual(
      expect.objectContaining({ credential_id: credentialId, state: 'allowed' }),
    );
  });

  test('your own agent’s held write says which tool is Ask each time, on which account (D263)', async () => {
    const write = await heldWrite({ own: true, holderCheck: true });
    const list = (await body(await owner.request('/v1/reviews'), 200)) as unknown as Record<
      string,
      unknown
    >[];
    expectContract('GET /v1/reviews', 200, list);
    const review = list.find((r) => r.review_id === write);
    expect(review).toMatchObject({
      yours: true,
      asked_because: {
        tool_id: 'calendar.write',
        tool: expect.any(String),
        account: expect.any(String),
      },
    });
    // What someone else's agent asks for has no such reason.
    const theirs = await heldWrite({ holderCheck: true });
    const mine = (await body(await member.request('/v1/reviews'), 200)) as unknown as Record<
      string,
      unknown
    >[];
    expect(mine.find((r) => r.review_id === theirs)).toMatchObject({ asked_because: null });
  });

  test("the holder confirms their own assistant's held write and read first (Ask me)", async () => {
    const { clientId, credentialId } = await assistant();
    const write = await heldWrite({ holderCheck: true, requestedBy: clientId });
    const grant = await granted();
    const { execution } = await harness.storage.system.executions.create(
      {
        ownerId,
        holderId: memberId,
        clientId,
        permissionId: idOf('permission', grant),
        capability: 'calendar.events',
        fingerprint: crypto.randomUUID(),
        parentId: null,
        recordIndex: null,
        kept: { input: {}, parts: [], skipped: [], order: [] },
        expiresAt: new Date(Date.now() + 600_000),
        review: 'pending',
      },
      new Date(),
    );
    const mine = (await body(await member.request('/v1/reviews'), 200)) as unknown as Record<
      string,
      unknown
    >[];
    expectContract('GET /v1/reviews', 200, mine);
    for (const [review, effect] of [
      [write, 'mutation'],
      [execution.id, 'read'],
    ] as const)
      expect(mine).toContainEqual(
        expect.objectContaining({
          review_id: review,
          effect,
          yours: true,
          account: null,
          assistant: 'Claude',
          assistant_credential_id: credentialId,
          assistant_client_id: clientId,
          agent_maker: expect.objectContaining({ kind: expect.any(String) }),
        }),
      );
    const owners = (await body(await owner.request('/v1/reviews'), 200)) as unknown as {
      review_id: string;
    }[];
    expect(owners.map((r) => r.review_id)).not.toContain(write);
    expect(owners.map((r) => r.review_id)).not.toContain(execution.id);
    expect(await body(await owner.request(`/v1/reviews/${write}`), 404)).toMatchObject({
      reason: 'review_not_found',
    });
    expect(await body(await member.request(`/v1/reviews/${write}`), 200)).toMatchObject({
      effect: 'mutation',
      account: null,
      content: { title: 'Lunch' },
    });
    // Confirmed by the holder, the write goes on to the owner.
    expect(await body(await member.json(`/v1/reviews/${write}`, { approve: true }), 200)).toEqual({
      execution_id: write,
      status: 'pending_review',
    });
    expect(
      (
        (await body(await owner.request('/v1/reviews'), 200)) as unknown as { review_id: string }[]
      ).map((r) => r.review_id),
    ).toContain(write);
    expect(
      await body(await member.json(`/v1/reviews/${execution.id}`, { approve: false }), 200),
    ).toEqual({ execution_id: execution.id, status: 'rejected' });
    // Decided once; the owner never sees it.
    for (const response of [
      await member.json(`/v1/reviews/${execution.id}`, { approve: true }),
      await member.request(`/v1/reviews/${execution.id}`),
    ])
      expect(await body(response, 409)).toMatchObject({ reason: 'review_already_decided' });
    expect(await body(await owner.request(`/v1/reviews/${execution.id}`), 404)).toMatchObject({
      reason: 'review_not_found',
    });
  });

  test('lists check their filters and page with cursors', async () => {
    expect((await owner.request('/v1/requests?role=nobody')).status).toBe(422);
    expect((await owner.request('/v1/grants?status=pending')).status).toBe(422);
    expect(await body(await owner.request('/v1/access?status=pending'), 422)).toMatchObject({
      reason: 'filter_invalid',
    });
    expect(await body(await member.request('/v1/access?target=nobody'), 404)).toMatchObject({
      reason: 'target_not_found',
    });
    await ask();
    await ask();
    const first = await owner.request('/v1/requests?status=pending&limit=1');
    const cursor = first.headers.get('x-next-cursor')!;
    expect(cursor).toBeTruthy();
    const [one] = (await first.json()) as { id: string }[];
    const [two] = (await (
      await owner.request(`/v1/requests?status=pending&limit=1&cursor=${cursor}`)
    ).json()) as { id: string }[];
    expect(two!.id).not.toBe(one!.id);
    expect(
      await body(await owner.request(`/v1/requests?status=denied&cursor=${cursor}`), 400),
    ).toMatchObject({ reason: 'cursor_mismatch' });

    const page = await body(await owner.request('/v1/access?role=owner&limit=1'), 200);
    expect(page.next_cursor).toEqual(expect.any(String));
    const after = await body(
      await owner.request(`/v1/access?role=owner&limit=1&cursor=${page.next_cursor as string}`),
      200,
    );
    expect((after.grants as { grant_id: string }[])[0]!.grant_id).not.toBe(
      (page.grants as { grant_id: string }[])[0]!.grant_id,
    );
  });
});

describe('a service the admin turned off', () => {
  test('Activity calls a refused use a provider failure, and filters it as one', async () => {
    const grant = await granted();
    const at = new Date(Date.UTC(2032, 0, 1, 12));
    await harness.storage.system.accessLog.record({
      ownerId,
      actor: 'client-1',
      requesterId: memberId,
      permissionId: idOf('permission', grant),
      capability: 'calendar.events',
      connectionId: accountId,
      outcome: 'integration_disabled:google_calendar',
      records: null,
      at,
    });
    const since = encodeURIComponent(at.toISOString());
    const list = (path = '') =>
      owner
        .request(`/v1/access-log?since=${since}${path}`)
        .then((r) => body(r, 200)) as Promise<unknown>;
    expect(await list()).toMatchObject([
      { outcome: 'upstream_error', denial_reason: 'integration_disabled:google_calendar' },
    ]);
    expect(await list('&outcome=upstream_error')).toHaveLength(1);
    expect(await list('&outcome=denied_policy')).toHaveLength(0);
  });
});

describe('one Google service at a time', () => {
  test('a phone disconnects with a DELETE that has no body and no content type', async () => {
    const token = await phoneSignIn();
    const subject = crypto.randomUUID();
    await harness.storage.system.connections.save({
      ownerId: memberId,
      connector: 'google',
      subject,
      label: `${subject.slice(0, 8)}@gmail.com`,
      scopes: [],
      accessToken: 'sealed',
      refreshToken: null,
      expiresAt: null,
    });
    const list = (await body(await phone(token, '/v1/connections'), 200)) as unknown as {
      id: string;
      connector_slug: string;
      external_account_label: string;
    }[];
    const calendar = list.find(
      (c) =>
        c.external_account_label.startsWith(subject.slice(0, 8)) &&
        c.connector_slug === 'google_calendar',
    )!;
    // As the Android app sends it: no Origin, no content type.
    const done = await body(
      await phone(token, `/v1/connections/${calendar.id}`, { method: 'DELETE' }),
      200,
    );
    expect(done).toMatchObject({ status: 'revoked' });
    // A browser's session still needs its own origin.
    expect(
      (
        await owner.request(`/v1/connections/${calendar.id}`, {
          method: 'DELETE',
          headers: { origin: 'https://elsewhere.example', 'content-type': 'text/plain' },
        })
      ).status,
    ).toBe(403);
  });

  test('connecting one service again does not bring back the others its consent lacks', async () => {
    // An account from before, with every service on it, waiting to be connected
    // again, as one connected through Composio or brought from Envoy is.
    const saved = await harness.storage.system.connections.save({
      ownerId,
      connector: 'google',
      subject: 'g-new',
      label: 'new@gmail.com',
      scopes: [],
      accessToken: 'sealed',
      refreshToken: null,
      expiresAt: null,
    });
    await harness.storage.system.connections.addProducts(
      saved.id,
      ['calendar', 'email', 'document'],
      new Date(),
    );
    await harness.storage.system.connections.setStatus(saved.id, 'reconnect_required');
    expect(Object.keys(await productsOf('new@gmail.com')).sort()).toEqual([
      'google_calendar',
      'google_docs',
      'google_gmail',
    ]);
    const started = await body(
      await owner.json('/v1/connections/start', {
        connector_slug: 'google_docs',
        redirect_uri: `${BASE}/app/connections/callback`,
      }),
      200,
    );
    // Google grants only the documents (fakeGoogle).
    const back = await owner.request(
      `/v1/connections/google/callback?state=${started.state as string}&code=c`,
    );
    expect(back.status).toBe(302);
    const list = (await body(await owner.request('/v1/connections'), 200)) as unknown as {
      connector_slug: string;
      external_account_label: string;
      status: string;
    }[];
    const status = Object.fromEntries(
      list
        .filter((c) => c.external_account_label === 'new@gmail.com')
        .map((c) => [c.connector_slug, c.status]),
    );
    expect(status).toEqual({
      google_docs: 'connected',
      google_calendar: 'revoked',
      google_gmail: 'revoked',
    });
  });
});

/**
 * The developer portal's API (D212, D221, D224, D232): a developer names a
 * connector after their username, gives its sign-in (OAuth 2 or an API key),
 * its API's document and its rule template; saving checks them all and keeps
 * it, and its maker then connects an account as any connector is connected.
 * Everyone sees every connector, only its maker connects and uses it, and the
 * open guide's examples compile. An API may send a header on every call and
 * mark a POST that only reads, as Notion's needs. Its accounts are locked as
 * any other's are (D198, D200).
 */
import { ConnectorRegistry, randomToken } from '@embassys/connector-sdk';
import { AccessError, Connections, Keyring } from '@embassys/core';
import {
  deviceKeyFromPrf,
  deviceStatement,
  makeSecret,
  rootOf,
  sealTo,
  vouch,
} from '@embassys/keys';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { EXAMPLE, LIMITS } from '../src/developer-guide.ts';
import { createEmbassy, embassyOptionsFromEnv } from '../src/index.ts';
import {
  ADMIN,
  assistantToken,
  allowReads,
  BASE,
  Browser,
  linkOf,
  phoneSession,
  SECRET,
  setUp,
  toolCall,
} from './helpers.ts';

/** A small Todoist-like API: who the account is, and its tasks. */
const TASKS_DOC = JSON.stringify({
  openapi: '3.1.0',
  servers: [{ url: 'https://api.tasks.example/' }],
  paths: {
    '/v1/user': { get: { operationId: 'user' } },
    '/v1/tasks': {
      get: {
        operationId: 'tasks',
        parameters: [
          { name: 'project_id', in: 'query', schema: { type: 'string' } },
          { name: 'cursor', in: 'query', schema: { type: 'string' } },
        ],
      },
      post: {
        operationId: 'add',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      },
    },
  },
});

/** The rule template: one read tool and one write tool over `tasks`. */
const RULES = `tools:
  - name: list_tasks
    title: List tasks
    description: Lists the open tasks in one project, a page at a time.
    effect: read
    call: tasks.tasks
    input:
      project_id: { type: string, maxLength: 64, description: The project's id }
      cursor: { type: string, maxLength: 200, optional: true, description: The next page }
    with: { project_id: input.project_id, cursor: input.cursor }
    items: response.results.filter(t, !t.checked)
    page: { input: cursor, next: response.next_cursor }
    output:
      record: { id: { type: string, maxLength: 64 }, title: { type: string, maxLength: 500 } }
      map: { id: item.id, title: item.content }
    release: ['true']
  - name: add_task
    title: Add a task
    description: Adds a task to the owner's inbox.
    effect: write
    call: tasks.add
    input:
      title: { type: string, maxLength: 500, description: What the task is }
    preview: [{ label: Task, value: input.title }]
    with: { body: { content: input.title } }
    output:
      record: { id: { type: string, maxLength: 64 } }
      map: { id: response.id }
`;

/** The portal's form for `@dev/tasks`, with `change` applied. */
function form(change: (body: Record<string, any>) => void = () => {}) {
  const body: Record<string, any> = {
    name: 'tasks',
    title: 'Tasks',
    apis: [{ name: 'tasks', url: 'https://docs.example/tasks.json' }],
    oauth: {
      authorize_url: 'https://tasks.example/oauth/authorize',
      token_url: 'https://api.tasks.example/oauth/token',
      scopes: 'data:read_write',
      client_auth: 'body',
      client_id: 'tasks-client',
      client_secret: 'tasks-secret',
      identify: { call: 'tasks.user', subject: 'response.id', label: 'response.email' },
    },
    rules: RULES,
  };
  change(body);
  return body;
}

const ID = '@dev/tasks';
const PATH = encodeURIComponent(ID);
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';

/** What the provider's token address was sent. */
const exchanged: URLSearchParams[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.href === 'https://docs.example/tasks.json') return new Response(TASKS_DOC);
  if (url.href === 'https://docs.example/guide.json') return new Response(GUIDE_DOC);
  if (url.hostname === 'api.tasks.example') {
    if (url.pathname === '/oauth/token') {
      const sent = new URLSearchParams(await request.text());
      exchanged.push(sent);
      if (sent.get('code') === 'bad')
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({
        access_token: 'tasks-token',
        token_type: 'Bearer',
        scope: 'data:read_write',
      });
    }
    if (request.headers.get('authorization') !== 'Bearer tasks-token')
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === '/v1/user') return Response.json({ id: 'u-7', email: 'dev@example.com' });
    if (url.pathname === '/v1/tasks')
      return Response.json({
        results: [{ id: 't1', content: 'Ship M4', checked: false }],
        next_cursor: null,
      });
  }
  if (url.href === 'https://docs.example/pages.json') return new Response(PAGES_DOC);
  if (url.hostname === 'api.pages.example') {
    // Like Notion: every call names the API's version, and the key is a bearer token.
    if (request.headers.get('pages-version') !== '2022-06-28')
      return Response.json({ error: 'missing version' }, { status: 400 });
    if (request.headers.get('authorization') !== 'Bearer pages-key')
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === '/v1/users/me')
      return Response.json({ id: 'bot-1', owner: { id: 'u-9' }, workspace: 'Olive’s pages' });
    if (url.pathname === '/v1/search' && request.method === 'POST')
      return Response.json({ results: [{ id: 'pg-1', url: 'https://pages.example/plan' }] });
  }
  return new Response('unexpected', { status: 599 });
}

/** A Notion-like API: who the key is, and a search that is a POST but only reads. */
const PAGES_DOC = JSON.stringify({
  openapi: '3.1.0',
  servers: [{ url: 'https://api.pages.example/v1' }],
  components: {
    parameters: {
      version: { name: 'Pages-Version', in: 'header', required: true, schema: { type: 'string' } },
    },
  },
  paths: {
    '/users/me': {
      get: { operationId: 'get_self', parameters: [{ $ref: '#/components/parameters/version' }] },
    },
    '/search': {
      post: {
        operationId: 'search',
        parameters: [{ $ref: '#/components/parameters/version' }],
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
  },
});

const PAGES_RULES = `tools:
  - name: search
    title: Find pages
    description: Finds pages by the words in their titles.
    effect: read
    call: pages.search
    input:
      query: { type: string, maxLength: 200, optional: true, description: Words in the title }
    with: { body: { query: input.query } }
    items: response.results
    output:
      record: { id: { type: string, maxLength: 64 }, url: { type: string, maxLength: 2000 } }
      map: { id: item.id, url: item.url }
    release: ['true']
`;

/** The form for \`@dev/pages\`, an API key connector, with \`change\` applied. */
function keyForm(change: (body: Record<string, any>) => void = () => {}) {
  const body: Record<string, any> = {
    name: 'pages',
    title: 'Pages',
    apis: [
      {
        name: 'pages',
        url: 'https://docs.example/pages.json',
        headers: 'Pages-Version: 2022-06-28',
        read_only: 'search',
      },
    ],
    sign_in: 'api_key',
    api_key: {
      label: 'Pages integration secret',
      help: 'In Pages, Settings, Integrations.',
      in: 'header',
      name: 'Authorization',
      value: "'Bearer ' + key",
      identify: {
        call: 'pages.get_self',
        subject: 'response.owner.id',
        label: 'response.workspace',
      },
    },
    rules: PAGES_RULES,
  };
  change(body);
  return body;
}

/** The guide's examples' APIs: tasks with a user, and a chat service with channels. */
const GUIDE_DOC = JSON.stringify({
  openapi: '3.1.0',
  servers: [{ url: 'https://api.guide.example/' }],
  paths: {
    '/user': { get: { operationId: 'get_user' } },
    '/tasks': {
      get: {
        operationId: 'list_tasks',
        parameters: [
          { name: 'project_id', in: 'query', schema: { type: 'string' } },
          { name: 'cursor', in: 'query', schema: { type: 'string' } },
        ],
      },
      post: {
        operationId: 'create_task',
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
    '/messages': {
      get: {
        operationId: 'list_messages',
        parameters: [
          { name: 'channel', in: 'query', schema: { type: 'string' } },
          { name: 'oldest', in: 'query', schema: { type: 'string' } },
        ],
      },
    },
    '/channels': { get: { operationId: 'list_channels' } },
  },
});

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const developer = new Browser(() => app);
let other: Browser;
let token: string;

async function join(email: string, handle: string): Promise<Browser> {
  const page = await developer.json('/v1/admin/invites', { email, role: 'member' });
  const link = await linkOf(page);
  const browser = new Browser(() => app);
  await browser.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Bo',
    password: 'member-password-1',
  });
  expect((await browser.signIn(email, 'member-password-1')).status).toBe(200);
  await named(browser, handle);
  return browser;
}

/** Gives a person their username, which their connectors are named after. */
async function named(browser: Browser, handle: string) {
  const done = await browser.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  expect(done.status).toBe(200);
}

/** Saves the form, which keeps it at once (D232). */
async function save(body: Record<string, unknown>): Promise<{ id: string; version: string }> {
  const saved = await developer.json('/v1/dev/form/save', body);
  expect(saved.status, await saved.clone().text()).toBe(200);
  return (await saved.json()) as { id: string; version: string };
}

/** Starts connecting the developer's account and returns the provider's sign-in address. */
async function connect(path = PATH): Promise<URL> {
  const start = await developer.form(`/v1/connections/${path}/start`, {});
  expect(start.status).toBe(303);
  return new URL(start.headers.get('location')!);
}

/**
 * The provider's return to the connector's redirect address; the developer
 * then lets their agents read it at once (every tool asks by default, D289).
 */
async function back(at: URL, code = 'code-1', path = PATH): Promise<Response> {
  const response = await developer.request(
    `/v1/connections/${path}/callback?state=${at.searchParams.get('state')}&code=${code}`,
  );
  await allowReads(developer);
  return response;
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(developer);
  other = await join('bo@example.com', 'bobo');
});
afterAll(() => harness.close());

describe('the developer portal', () => {
  test('is closed until the admin turns custom connectors on; its guide is open to anyone', async () => {
    const closed = await developer.request('/v1/dev/connectors');
    expect(closed.status).toBe(404);
    expect(await closed.json()).toMatchObject({ reason: 'custom_connectors_off' });
    await developer.json('/v1/admin/custom-connectors', { mode: 'on' });
    expect(await (await developer.request('/v1/dev/connectors')).json()).toEqual([]);
    const guide = await new Browser(() => app).request('/developers/guide');
    expect(guide.status).toBe(200);
    expect(await guide.text()).toContain('The rule template');
  });

  test('a connector is named after its developer’s username', async () => {
    await named(developer, 'dev');
    const checked = await developer.json('/v1/dev/form/check', form());
    expect(checked.status, await checked.clone().text()).toBe(200);
    expect(await checked.json()).toMatchObject({
      id: ID,
      version: '1.0.0',
      redirect_uri: `http://localhost:8787/v1/connections/${PATH}/callback`,
      tools: [{ action: `${ID}.list_tasks` }, { action: `${ID}.add_task` }],
    });
  });

  test('checks the name, the documents, the sign-in’s addresses and the rule template, each at its field', async () => {
    const problems = async (body: Record<string, unknown>) => {
      const refused = await developer.json('/v1/dev/form/check', body);
      expect(refused.status).toBe(422);
      return ((await refused.json()) as { details: { problems: unknown[] } }).details.problems;
    };
    for (const name of ['gmail', 'google', 'g00gle', 'Tasks!'])
      expect(await problems(form((b) => (b.name = name)))).toEqual([
        expect.objectContaining({ path: '/name' }),
      ]);
    expect(
      await problems(form((b) => (b.oauth.token_url = 'http://api.tasks.example/oauth/token'))),
    ).toEqual([expect.objectContaining({ path: '/auth/tokenUrl' })]);
    expect(
      await problems(form((b) => (b.apis = [{ name: 'tasks', url: 'https://docs.example/none' }]))),
    ).toEqual([expect.objectContaining({ path: '/apis/0' })]);
    // A problem in the rule template is at its own line there.
    const rules = RULES.replace('call: tasks.add', 'call: tasks.remove');
    const line = rules.split('\n').findIndex((l) => l.includes('tasks.remove')) + 1;
    expect(await problems(form((b) => (b.rules = rules)))).toEqual([
      expect.objectContaining({ path: expect.stringMatching(/^\/rules\/tools\/1/), line }),
    ]);
    expect(await problems(form((b) => (b.rules = 'tools: [')))).toEqual([
      expect.objectContaining({ path: '/rules' }),
    ]);
  });

  test('saving keeps it at once, its client sealed, and asks the provider nothing', async () => {
    const before = exchanged.length;
    expect(await save(form())).toEqual({ id: ID, version: '1.0.0' });
    expect(exchanged.length).toBe(before);
    expect(await (await developer.request('/v1/dev/connectors')).json()).toEqual([
      expect.objectContaining({ id: ID, title: 'Tasks', mine: true, live: '1.0.0', tool_count: 2 }),
    ]);
    expect(
      JSON.stringify(await harness.storage.system.settings.get('custom-connectors')),
    ).not.toContain('tasks-secret');
    // Its developer now has Custom connectors on Home; someone else has not.
    const developerOf = async (who: Browser) =>
      ((await (await who.request('/app/api/setup')).json()) as { developer?: boolean }).developer;
    expect(await developerOf(developer)).toBe(true);
    expect(await developerOf(other)).toBe(false);
  });

  test('nobody else lists or reads a connector; its developer reads all of it (D233)', async () => {
    expect(await (await other.request('/v1/dev/connectors')).json()).toEqual([]);
    const seen = await other.request(`/v1/dev/connectors/${PATH}`);
    expect(seen.status).toBe(404);
    expect(JSON.stringify(await seen.json())).not.toContain('tasks');
    const mine = (await (await developer.request(`/v1/dev/connectors/${PATH}`)).json()) as Record<
      string,
      unknown
    >;
    expect(mine).toMatchObject({ mine: true, client_id: 'tasks-client' });
  });

  test('its developer connects their account as any connector, which is its sign-in; nobody else can connect it', async () => {
    const at = await connect();
    expect(at.origin + at.pathname).toBe('https://tasks.example/oauth/authorize');
    expect(at.searchParams.get('client_id')).toBe('tasks-client');
    expect(at.searchParams.get('redirect_uri')).toBe(
      `http://localhost:8787/v1/connections/${PATH}/callback`,
    );
    expect(at.searchParams.get('code_challenge')).toBeTruthy();
    // A sign-in that does not work connects nothing.
    expect((await back(at, 'bad')).status).toBe(400);
    expect(await (await developer.request('/v1/connections')).text()).not.toContain(
      'dev@example.com',
    );
    expect((await back(await connect(), 'code-2')).status).toBe(302);
    expect(exchanged.at(-1)?.get('client_secret')).toBe('tasks-secret');
    expect(await (await developer.request('/v1/connections')).text()).toContain('dev@example.com');
    token = await assistantToken(() => app, developer, CLIENT, CALLBACK);
    const ran = await toolCall(() => app, token, 'run_action', {
      action: `${ID}.list_tasks`,
      version: '1.0.0',
      input: { project_id: 'p-inbox' },
    });
    expect(JSON.stringify(ran)).toContain('Ship M4');
    expect((await other.form(`/v1/connections/${PATH}/start`, {})).status).not.toBe(303);
  });

  test('editing keeps the saved client and documents, and serves the new version at once', async () => {
    await save(
      form((b) => {
        b.id = ID;
        b.title = 'My tasks';
        b.apis = [{ name: 'tasks' }];
        b.oauth.client_secret = '';
      }),
    );
    expect((await back(await connect())).status).toBe(302);
    expect(exchanged.at(-1)?.get('client_secret')).toBe('tasks-secret');
    const now = (await (await developer.request(`/v1/dev/connectors/${PATH}`)).json()) as Record<
      string,
      unknown
    >;
    expect(now).toMatchObject({ title: 'My tasks', live: '1.0.1' });
    // Someone else's connector is not theirs to edit.
    expect(
      (
        await other.json(
          '/v1/dev/form/check',
          form((b) => (b.id = ID)),
        )
      ).status,
    ).toBe(404);
    // A second connector of the same name is refused.
    expect((await developer.json('/v1/dev/form/check', form())).status).toBe(422);
  });

  test('an OAuth connector is never published as a bare file, which has no client', async () => {
    const file = await developer.json('/v1/dev/connectors', {
      file: 'manifest: embassy.connector/1',
    });
    expect(file.status).toBe(422);
    const saved = (await (await developer.request(`/v1/dev/connectors/${PATH}`)).json()) as {
      versions: unknown[];
    };
    expect(saved.versions).toHaveLength(2);
  });

  test('the guide’s examples compile', async () => {
    const guide = (rules: string, apis: { name: string }[]) =>
      developer.json('/v1/dev/form/check', {
        ...form(),
        name: 'guide',
        apis: apis.map((api) => ({ ...api, url: 'https://docs.example/guide.json' })),
        oauth: {
          ...form().oauth,
          identify: {
            call: `${apis[0]!.name}.get_user`,
            subject: 'response.id',
            label: 'response.id',
          },
        },
        rules,
      });
    const tasks = await guide(EXAMPLE, [{ name: 'tasks' }]);
    expect(tasks.status, await tasks.clone().text()).toBe(200);
    const chat = await guide(LIMITS, [{ name: 'chat' }]);
    expect(chat.status, await chat.clone().text()).toBe(200);
  });
});

describe('an API key connector, and an API like Notion’s', () => {
  const PAGES = '@dev/pages';
  const problems = async (body: Record<string, unknown>, path = '/v1/dev/form/save') => {
    const refused = await developer.json(path, body);
    expect(refused.status, await refused.clone().text()).toBe(422);
    return ((await refused.json()) as { details: { problems: unknown[] } }).details.problems;
  };
  const listed = async () =>
    ((await (await developer.request('/v1/dev/connectors')).json()) as { id: string }[]).map(
      (c) => c.id,
    );

  test('saving keeps it without a key', async () => {
    expect(await listed()).not.toContain(PAGES);
    expect(await save(keyForm())).toEqual({ id: PAGES, version: '1.0.0' });
    expect(await listed()).toContain(PAGES);
  });

  test('its page shows how the key is sent, and the API’s header and read-only search', async () => {
    const seen = (await (
      await developer.request(`/v1/dev/connectors/${encodeURIComponent(PAGES)}`)
    ).json()) as Record<string, unknown>;
    expect(seen).toMatchObject({
      sign_in: {
        type: 'api_key',
        label: 'Pages integration secret',
        send: { in: 'header', name: 'Authorization', value: "'Bearer ' + key" },
        identify: { call: 'pages.get_self' },
      },
      apis: [
        {
          name: 'pages',
          operations: ['search', 'get_self'],
          headers: { 'Pages-Version': '2022-06-28' },
          read_only: ['search'],
        },
      ],
      tools: [{ action: `${PAGES}.search`, effect: 'read' }],
    });
  });

  test('its developer connects with their key and its search runs as a read, the header sent', async () => {
    // A key that does not work connects nothing.
    expect(
      (await developer.json('/v1/connections/key', { connector: PAGES, key: 'wrong-key' })).status,
    ).toBe(422);
    const connected = await developer.json('/v1/connections/key', {
      connector: PAGES,
      key: 'pages-key',
    });
    expect(connected.status, await connected.clone().text()).toBe(200);
    expect(await connected.json()).toMatchObject({ label: 'Olive’s pages' });
    await allowReads(developer);
    // The assistant the developer connected before finds the new connector's tools.
    const ran = await toolCall(() => app, token, 'run_action', {
      action: `${PAGES}.search`,
      version: '1.0.0',
      input: { query: 'plan' },
    });
    expect(JSON.stringify(ran)).toContain('pages.example/plan');
    expect(
      (await other.json('/v1/connections/key', { connector: PAGES, key: 'pages-key' })).status,
    ).toBe(404);
  });

  test('a header line that is not Name: value, and a POST nobody marked, are refused at the API', async () => {
    expect(
      await problems(
        keyForm((b) => {
          b.name = 'pages-two';
          b.apis[0].headers = 'Pages-Version 2022';
        }),
        '/v1/dev/form/check',
      ),
    ).toEqual([expect.objectContaining({ path: '/apis/0/headers' })]);
    expect(
      await problems(
        keyForm((b) => {
          b.name = 'pages-two';
          b.apis[0].read_only = '';
        }),
        '/v1/dev/form/check',
      ),
    ).toEqual([
      expect.objectContaining({
        path: '/rules/tools/0/call',
        message: expect.stringContaining('a read tool calls a GET'),
      }),
    ]);
  });

  test('an authorize address’s own query, such as owner=user, goes with the sign-in', async () => {
    await save(
      form((b) => {
        b.name = 'owned';
        b.oauth.authorize_url = 'https://tasks.example/oauth/authorize?owner=user';
      }),
    );
    const at = await connect(encodeURIComponent('@dev/owned'));
    expect(at.origin + at.pathname).toBe('https://tasks.example/oauth/authorize');
    expect(at.searchParams.get('owner')).toBe('user');
    expect(at.searchParams.get('client_id')).toBe('tasks-client');
    expect(
      await problems(
        form((b) => {
          b.name = 'owned-two';
          b.oauth.authorize_url = 'https://tasks.example/oauth/authorize?state=mine';
        }),
        '/v1/dev/form/check',
      ),
    ).toEqual([expect.objectContaining({ path: '/auth/authorizeUrl' })]);
  });
});

describe('its developer’s account in the portal, disconnected and deleted (D236)', () => {
  const TWO = '@dev/pages-two';
  const TWO_PATH = encodeURIComponent(TWO);
  type Account = { id: string; external_account_label: string; status: string };
  const page = async () =>
    (await (await developer.request(`/v1/dev/connectors/${TWO_PATH}`)).json()) as {
      accounts: Account[];
    };
  const inList = async () =>
    (
      (await (await developer.request('/v1/dev/connectors')).json()) as {
        id: string;
        accounts: Account[];
      }[]
    ).find((c) => c.id === TWO);

  test('the list and the page say how its account is, and a disconnected one stays listed', async () => {
    expect(await save(keyForm((b) => (b.name = 'pages-two')))).toEqual({
      id: TWO,
      version: '1.0.0',
    });
    expect((await inList())?.accounts).toEqual([]);
    const connected = await developer.json('/v1/connections/key', {
      connector: TWO,
      key: 'pages-key',
    });
    expect(connected.status, await connected.clone().text()).toBe(200);
    const [account] = (await page()).accounts;
    expect(account).toMatchObject({ external_account_label: 'Olive’s pages', status: 'connected' });
    expect((await inList())?.accounts).toEqual([account]);
    // Disconnected: still in the portal, as disconnected, to connect again.
    const gone = await developer.request(`/v1/connections/${account!.id}`, { method: 'DELETE' });
    expect(gone.status, await gone.clone().text()).toBe(200);
    expect((await inList())?.accounts).toEqual([{ ...account, status: 'revoked' }]);
    const again = await developer.json('/v1/connections/key', { connector: TWO, key: 'pages-key' });
    expect(again.status, await again.clone().text()).toBe(200);
    expect((await page()).accounts.map((a) => a.status)).toEqual(['connected']);
  });

  test('deleting it removes its account and the connector, and only its developer may', async () => {
    const refused = await other.request(`/v1/dev/connectors/${TWO_PATH}`, { method: 'DELETE' });
    expect(refused.status).toBe(404);
    const deleted = await developer.request(`/v1/dev/connectors/${TWO_PATH}`, { method: 'DELETE' });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, accounts_removed: 1 });
    expect(await inList()).toBeUndefined();
    expect((await developer.request(`/v1/dev/connectors/${TWO_PATH}`)).status).toBe(404);
    const accounts = (await (await developer.request('/v1/connections')).json()) as {
      connector_slug: string;
    }[];
    expect(accounts.some((a) => a.connector_slug.includes('pages-two'))).toBe(false);
    // Its action is gone with it; the other connectors are untouched.
    const ran = await toolCall(() => app, token, 'run_action', {
      action: `${TWO}.search`,
      version: '1.0.0',
      input: { query: 'plan' },
    });
    expect(JSON.stringify(ran)).not.toContain('pages.example/plan');
    expect(
      (await developer.request(`/v1/dev/connectors/${encodeURIComponent('@dev/pages')}`)).status,
    ).toBe(200);
    // Its name is free again.
    expect(await save(keyForm((b) => (b.name = 'pages-two')))).toEqual({
      id: TWO,
      version: '1.0.0',
    });
    expect((await page()).accounts).toEqual([]);
  });
});

describe('from a phone app, as on the web (D232)', () => {
  const phone = (token: string, path: string, body?: unknown) =>
    app.request(`${BASE}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-envoy-mobile-session': token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });

  test('the portal’s API answers a phone session: the list, a connector’s page, checking and saving', async () => {
    const token = await phoneSession(() => app, ADMIN.email, ADMIN.password);
    const list = (await (await phone(token, '/v1/dev/connectors')).json()) as { id: string }[];
    expect(list.map((c) => c.id)).toContain(ID);
    expect(await (await phone(token, `/v1/dev/connectors/${PATH}`)).json()).toMatchObject({
      id: ID,
      mine: true,
      client_id: 'tasks-client',
    });
    const body = form((b) => (b.name = 'from-phone'));
    expect((await phone(token, '/v1/dev/form/check', body)).status).toBe(200);
    const saved = await phone(token, '/v1/dev/form/save', body);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toEqual({ id: '@dev/from-phone', version: '1.0.0' });
  });

  test('the app connects its maker’s account through the provider, and finishes it with its own session', async () => {
    const token = await phoneSession(() => app, ADMIN.email, ADMIN.password);
    const state = randomToken();
    const started = await phone(token, '/auth/mobile/connections', {
      connector_slug: ID,
      state,
      platform: 'ios',
    });
    expect(started.status, await started.clone().text()).toBe(200);
    const { authorization_url } = (await started.json()) as { authorization_url: string };
    // The app's browser is signed in as nobody.
    const browser = new Browser(() => app);
    const opened = await browser.request(authorization_url);
    expect(opened.status).toBe(302);
    const provider = new URL(opened.headers.get('location')!);
    expect(provider.origin + provider.pathname).toBe('https://tasks.example/oauth/authorize');
    expect(provider.searchParams.get('redirect_uri')).toBe(
      `${BASE}/v1/connections/${PATH}/callback`,
    );
    const returned = await browser.request(
      `/v1/connections/${PATH}/callback?state=${provider.searchParams.get('state')}&code=code-4`,
    );
    expect(returned.status).toBe(302);
    const page = new URL(returned.headers.get('location')!, BASE);
    expect(page.pathname).toBe('/app/connections/callback');
    const toApp = await browser.request(`${page.pathname}${page.search}`);
    expect(toApp.status).toBe(303);
    const back = new URL(toApp.headers.get('location')!);
    expect(back.protocol + back.host).toBe('com.embassys.ios:connection');
    expect(back.searchParams.get('app_state')).toBe(state);
    const finished = await phone(
      token,
      `/v1/connections/composio/callback?session_uri=${back.searchParams.get('session_uri')}`,
    );
    expect(finished.status, await finished.clone().text()).toBe(200);
    expect(JSON.stringify(await finished.json())).toContain('dev@example.com');
    // Nobody else's app can connect it.
    const theirs = await phoneSession(() => app, 'bo@example.com', 'member-password-1');
    expect(
      (
        await phone(theirs, '/auth/mobile/connections', {
          connector_slug: ID,
          state: randomToken(),
          platform: 'ios',
        })
      ).status,
    ).toBe(404);
  });
});

describe('its accounts, locked as any other’s (D198, D200)', () => {
  /** The developer's accounts of their custom connectors. */
  const custom = async () => {
    const id = ((await (await developer.request('/v1/me')).json()) as { id: string }).id;
    return (await harness.storage.system.connections.list(idOf('user', id))).filter((row) =>
      row.connector.startsWith('@dev/'),
    );
  };
  /** What someone holding the database and the deploy secret, and nothing else, reads. */
  const withDatabaseAndSecret = async (row: Awaited<ReturnType<typeof custom>>[number]) => {
    const keyring = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    const connections = new Connections({
      store: harness.storage.system.connections,
      registry: new ConnectorRegistry(),
      vault: keyring.vault,
      publicUrl: BASE,
      fetch: outbound,
    });
    return connections.accessToken({ ...row, expiresAt: null });
  };
  const runs = async (who: string) => {
    const tasks = JSON.stringify(
      await toolCall(() => app, who, 'run_action', {
        action: `${ID}.list_tasks`,
        input: { project_id: 'p-inbox' },
      }),
    );
    const pages = JSON.stringify(
      await toolCall(() => app, who, 'run_action', {
        action: '@dev/pages.search',
        input: { query: 'plan' },
      }),
    );
    return { tasks, pages };
  };

  test('locking locks its OAuth and API key accounts; the agent signed in before still runs its actions', async () => {
    const rows = await custom();
    expect(rows.map((r) => r.connector).sort()).toEqual(['@dev/pages', ID]);
    for (const row of rows) expect(await withDatabaseAndSecret(row)).toMatch(/-(token|key)$/);

    const id = ((await (await developer.request('/v1/me')).json()) as { id: string }).id;
    const root = await rootOf(await makeSecret());
    const credentialId = await harness.addPasskey(id);
    const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
    const set = await developer.json('/v1/keys/root', {
      vouch_public_key: root.vouchPublicKey,
      lock_public_key: root.lock.publicKey,
      device: {
        credential_id: credentialId,
        name: 'Phone',
        public_key: device.publicKey,
        vouch: await vouch(
          root,
          deviceStatement({ userId: id, credentialId, publicKey: device.publicKey }),
        ),
        root_copy: await sealTo(device.publicKey, new Uint8Array(32), 'test'),
      },
    });
    expect(set.status, await set.clone().text()).toBe(201);
    const locked = await developer.json('/v1/keys/lock', {});
    expect(((await locked.json()) as { locked: number }).locked).toBeGreaterThanOrEqual(2);
    for (const row of await custom())
      await expect(withDatabaseAndSecret(row)).rejects.toThrow(AccessError);

    const { tasks, pages } = await runs(token);
    expect(tasks).toContain('Ship M4');
    expect(pages).toContain('pages.example/plan');
  });

  test('connecting again while locked locks the new tokens at once, and its own agent keeps them', async () => {
    expect((await back(await connect(), 'code-3')).status).toBe(302);
    expect(
      (await developer.json('/v1/connections/key', { connector: '@dev/pages', key: 'pages-key' }))
        .status,
    ).toBe(200);
    for (const row of await custom())
      await expect(withDatabaseAndSecret(row)).rejects.toThrow(AccessError);
    const { tasks, pages } = await runs(token);
    expect(tasks).toContain('Ship M4');
    expect(pages).toContain('pages.example/plan');
  });

  test('an agent signed in since is refused until a device gives it the accounts', async () => {
    const later = await assistantToken(() => app, developer, CLIENT, CALLBACK);
    const { tasks, pages } = await runs(later);
    expect(tasks).toContain('locked');
    expect(tasks).not.toContain('Ship M4');
    expect(pages).toContain('locked');
  });
});

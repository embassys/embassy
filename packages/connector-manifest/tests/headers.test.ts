/**
 * What a provider like Notion needs of a connector (D224): a header every call
 * sends (`apis.<name>.headers`), a search that is a POST but only reads
 * (`apis.<name>.readOnly`), and an authorize address with its own query
 * (`?owner=user`), which the form keeps as `extraParams`. And an API key
 * connector made from the form, as Cloudflare's would be.
 */
import { apiKeyOf, oauthOf } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vite-plus/test';
import {
  compileConnector,
  connectorFromForm,
  importApi,
  parseConnectorFile,
  sha256,
  type ConnectorForm,
} from '../src/index.ts';
import { fakeTodoist } from './helpers.ts';

const here = new URL('fixtures/', import.meta.url);
const document = new Uint8Array(readFileSync(new URL('notion-openapi.json', here)));
const RULES = readFileSync(new URL('notion.rules.yaml', here), 'utf8');

const IDENTIFY = {
  call: 'notion.get_self',
  subject: 'response.bot.owner.user.id',
  label: "response.bot.workspace_name + ' (Notion)'",
};

async function form(change: (form: ConnectorForm) => void = () => {}): Promise<ConnectorForm> {
  const made: ConnectorForm = {
    name: '@olive/notion',
    version: '1.0.0',
    title: 'Notion',
    apis: [
      {
        name: 'notion',
        openapi: 'notion.openapi',
        sha256: await sha256(document),
        headers: { 'Notion-Version': '2022-06-28' },
        readOnly: ['search'],
      },
    ],
    auth: {
      type: 'oauth2',
      authorizeUrl: 'https://api.notion.com/v1/oauth/authorize?owner=user',
      tokenUrl: 'https://api.notion.com/v1/oauth/token',
      scopes: [],
      clientAuth: 'basic',
      identify: IDENTIFY,
    },
    rules: RULES,
  };
  change(made);
  return made;
}

/** The form's file compiled over the Notion document; or its problems. */
async function compile(made: ConnectorForm) {
  const text = connectorFromForm(made);
  if (text.text === null) return { connector: null, problems: text.problems };
  const parsed = parseConnectorFile(text.text);
  if (!parsed.file) return { connector: null, problems: parsed.problems };
  const imported = await importApi('notion', parsed.file.apis.notion!, document);
  if (!imported.api) return { connector: null, problems: imported.problems };
  return compileConnector(parsed.file, { notion: imported.api });
}

/** A fake Notion: who the token is, and every search answers one page. */
function fakeNotion() {
  return fakeTodoist((call) =>
    call.url.pathname === '/v1/users/me'
      ? jsonResponse({
          id: 'bot-1',
          bot: { workspace_name: 'Olive’s', owner: { type: 'user', user: { id: 'u-1' } } },
        })
      : call.url.pathname === '/v1/search'
        ? jsonResponse({
            results: [{ id: 'pg-1', object: 'page', url: 'https://notion.so/Plan-pg1' }],
          })
        : jsonResponse({ id: 'pg-2', url: 'https://notion.so/New-pg2' }),
  );
}

describe('a connector like Notion’s', () => {
  test('compiles, its search a read tool though a POST', async () => {
    const compiled = await compile(await form());
    expect(compiled.problems).toEqual([]);
    expect(compiled.connector!.capabilities.map((c) => [c.id, c.effect])).toEqual([
      ['@olive/notion.search', 'read'],
      ['@olive/notion.create_page', 'write'],
      ['@olive/notion.add_paragraph', 'write'],
    ]);
  });

  test('every call sends the API’s headers, the call that names the account too', async () => {
    const { connector } = await compile(await form());
    const { fetch, calls } = fakeNotion();
    const search = connector!.capabilities[0]!;
    const output = (await search.run(
      testContext({ settings: {}, fetch }),
      search.input.parse({ query: 'plan' }),
    )) as { records: { id: string }[] };
    expect(output.records.map((r) => r.id)).toEqual(['pg-1']);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers.get('notion-version')).toBe('2022-06-28');
    expect(calls[0]!.body).toMatchObject({ query: 'plan', filter: { value: 'page' } });

    const auth = oauthOf(connector!.definition)!;
    const who = await auth.identify({ accessToken: 'test-token' }, fetch);
    expect(who).toEqual({ subject: 'u-1', label: 'Olive’s (Notion)' });
    expect(calls[1]!.headers.get('notion-version')).toBe('2022-06-28');
  });

  test('the authorize address’s own query is sent with the sign-in', async () => {
    const { connector } = await compile(await form());
    const url = new URL(
      oauthOf(connector!.definition)!.authorizeUrl({
        settings: { clientId: 'client', clientSecret: 'secret' },
        redirectUri: 'https://embassy.example/callback',
        state: 'state',
        codeChallenge: 'challenge',
        kinds: connector!.definition.kinds,
      }),
    );
    expect(url.origin + url.pathname).toBe('https://api.notion.com/v1/oauth/authorize');
    expect(url.searchParams.get('owner')).toBe('user');
    expect(url.searchParams.get('client_id')).toBe('client');
  });

  test('refuses OAuth’s own parameters in the authorize address', async () => {
    const made = await form((f) => {
      if (f.auth.type === 'oauth2') f.auth.authorizeUrl += '&redirect_uri=https://evil.example';
    });
    expect(connectorFromForm(made).problems).toEqual([
      expect.objectContaining({ path: '/auth/authorizeUrl' }),
    ]);
  });

  test('a POST nobody marked is no read tool', async () => {
    const compiled = await compile(await form((f) => delete f.apis[0]!.readOnly));
    expect(compiled.problems).toEqual([
      expect.objectContaining({
        path: '/tools/0/call',
        message: expect.stringContaining('a read tool calls a GET'),
      }),
    ]);
  });

  test('without the header, the call that names the account misses it', async () => {
    const compiled = await compile(await form((f) => delete f.apis[0]!.headers));
    expect(compiled.problems).toContainEqual(
      expect.objectContaining({
        path: '/auth/identify/with',
        message: 'misses Notion-Version, which get_self requires',
      }),
    );
  });

  test('a tool cannot set a header the API sends, nor the API one the server sets', async () => {
    const setting = await compile(
      await form((f) => {
        f.rules = f.rules.replace(
          '      body: { query: input.query,',
          '      Notion-Version: "\'2021-01-01\'"\n      body: { query: input.query,',
        );
      }),
    );
    expect(setting.problems).toContainEqual(
      expect.objectContaining({ path: '/tools/0/with/Notion-Version' }),
    );
    const server = await compile(
      await form((f) => {
        f.apis[0]!.headers = { 'Notion-Version': '2022-06-28', Authorization: 'Bearer mine' };
      }),
    );
    expect(server.problems).toContainEqual(
      expect.objectContaining({
        path: '/apis/notion/headers/Authorization',
        message: 'is a header only the server sets',
      }),
    );
  });

  test('marking an operation no tool calls is a problem at the API', async () => {
    const made = await form((f) => f.apis[0]!.readOnly!.push('create_page_x'));
    expect(connectorFromForm(made).problems).toEqual([
      expect.objectContaining({ path: '/apis/0/readOnly' }),
    ]);
  });
});

describe('an API key connector from the form', () => {
  const keyed = () =>
    form((f) => {
      f.auth = {
        type: 'api_key',
        label: 'Notion internal integration secret',
        help: 'In Notion, Settings, Connections, Develop or manage integrations.',
        send: { in: 'header', name: 'Authorization', value: "'Bearer ' + key" },
        identify: IDENTIFY,
      };
    });

  test('compiles, and its key goes where the form says', async () => {
    const { connector, problems } = await compile(await keyed());
    expect(problems).toEqual([]);
    const auth = apiKeyOf(connector!.definition)!;
    expect(auth.label).toBe('Notion internal integration secret');
    const { fetch, calls } = fakeNotion();
    const who = await auth.identify({ key: 'secret_abc' }, fetch);
    expect(who.subject).toBe('u-1');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer secret_abc');
    expect(calls[0]!.headers.get('notion-version')).toBe('2022-06-28');
  });

  test('the key’s header cannot be one the API sends too', async () => {
    const made = await keyed();
    made.apis[0]!.headers = { 'Notion-Version': '2022-06-28', authorization: 'x' };
    const { problems } = await compile(made);
    expect(problems).toContainEqual(
      expect.objectContaining({ path: '/apis/notion/headers/Authorization' }),
    );
  });
});

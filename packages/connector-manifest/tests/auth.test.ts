import { apiKeyOf, ConnectorRegistry, oauthOf } from '@embassys/connector-sdk';
import { jsonResponse } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import {
  compileConnector,
  importApi,
  parseConnectorFile,
  sha256,
  type ConnectorFile,
} from '../src/index.ts';
import { compiled, todoistConnector, todoistFile, variant } from './helpers.ts';

const SETTINGS = { clientId: 'client-1', clientSecret: 'secret-1' };

/** Answers by path, recording each request. */
function provider(answer: (request: Request) => Response) {
  const requests: Request[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    return answer(request);
  };
  return { fetch, requests };
}

describe('signing in with OAuth 2', () => {
  test('the Todoist reference signs in through Todoist’s own flow, the client from the settings', async () => {
    const { definition } = await todoistConnector();
    const auth = oauthOf(definition)!;
    expect(auth).not.toBeNull();
    const url = new URL(
      auth.authorizeUrl({
        settings: SETTINGS,
        redirectUri: 'https://embassy.example/v1/connections/@embassys%2Ftodoist/callback',
        state: 'state-1',
        codeChallenge: 'challenge-1',
        kinds: ['task'],
      }),
    );
    expect(url.origin + url.pathname).toBe('https://app.todoist.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'client-1',
      scope: 'data:read_write',
      state: 'state-1',
      code_challenge: 'challenge-1',
      code_challenge_method: 'S256',
      response_type: 'code',
    });
  });

  test('the code exchange posts the client in the form, and the account is named by Todoist’s user', async () => {
    const { definition } = await todoistConnector();
    const auth = oauthOf(definition)!;
    const { fetch, requests } = provider((request) => {
      if (request.url === 'https://api.todoist.com/oauth/access_token')
        return jsonResponse({
          access_token: 'tok-1',
          token_type: 'Bearer',
          scope: 'data:read_write',
        });
      if (request.url === 'https://api.todoist.com/api/v1/user')
        return jsonResponse({ id: 'u-7', email: 'ann@example.com', full_name: 'Ann' });
      return jsonResponse({}, 404);
    });
    const tokens = await auth.exchange(
      {
        settings: SETTINGS,
        redirectUri: 'https://embassy.example/cb',
        code: 'code-1',
        codeVerifier: 'v-1',
      },
      fetch,
    );
    expect(tokens).toMatchObject({
      accessToken: 'tok-1',
      refreshToken: null,
      scopes: ['data:read_write'],
    });
    const form = new URLSearchParams(await requests[0]!.text());
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code-1',
      code_verifier: 'v-1',
      client_id: 'client-1',
      client_secret: 'secret-1',
    });
    expect(await auth.identify({ accessToken: 'tok-1' }, fetch)).toEqual({
      subject: 'u-7',
      label: 'ann@example.com',
    });
    expect(requests[1]!.headers.get('authorization')).toBe('Bearer tok-1');
  });

  test('a token response elsewhere than OAuth 2’s fields is read where the file says', async () => {
    const file = variant(todoistFile(), (copy) => {
      if (copy.auth.type !== 'oauth2') return;
      copy.auth.tokenResponse = {
        accessToken: 'response.authed_user.access_token',
        scopes: "response.authed_user.scope.split(',')",
      };
    });
    const { connector, problems } = await compiled(file);
    expect(problems).toEqual([]);
    const { fetch } = provider(() =>
      jsonResponse({ ok: true, authed_user: { access_token: 'user-tok', scope: 'a,b' } }),
    );
    const tokens = await oauthOf(connector!.definition)!.exchange(
      {
        settings: SETTINGS,
        redirectUri: 'https://embassy.example/cb',
        code: 'c',
        codeVerifier: 'v',
      },
      fetch,
    );
    expect(tokens).toMatchObject({ accessToken: 'user-tok', scopes: ['a', 'b'] });
  });

  test('registers with a client in its settings, the secret marked so the server seals it', async () => {
    const { definition } = await todoistConnector();
    const registry = new ConnectorRegistry().add(definition, SETTINGS);
    expect(registry.get('@embassys/todoist')?.settings).toEqual(SETTINGS);
    expect(() => new ConnectorRegistry().add(definition, {})).toThrow();
  });
});

/** A small API whose accounts sign in with a key. */
const keyedDocument = {
  openapi: '3.1.0',
  servers: [{ url: 'https://api.keyed.example/v1' }],
  paths: {
    '/me': { get: { operationId: 'me' } },
    '/zones': {
      get: {
        operationId: 'zones',
        parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
      },
    },
  },
};

async function keyedConnector(send: { in: 'header' | 'query'; name: string; value: string }) {
  const bytes = new TextEncoder().encode(JSON.stringify(keyedDocument));
  const text = `
manifest: embassy.connector/1
name: '@acme/keyed'
version: 0.1.0
title: Keyed
apis:
  keyed: { openapi: keyed.json, sha256: ${await sha256(bytes)}, operations: [me, zones] }
auth:
  type: api_key
  label: Keyed API token
  help: Make one under Settings, API tokens.
  send: { in: ${send.in}, name: ${send.name}, value: "${send.value}" }
  identify: { call: keyed.me, subject: response.id, label: response.email }
tools:
  - name: list_zones
    title: List zones
    description: Lists the zones on the account, a page at a time.
    effect: read
    call: keyed.zones
    input:
      page: { type: integer, minimum: 1, maximum: 100, default: 1, description: Which page }
    with: { page: input.page }
    items: response.zones
    output:
      record: { id: { type: string, maxLength: 64 }, name: { type: string, maxLength: 253 } }
      map: { id: item.id, name: item.name }
    release: ['true']
`;
  const parsed = parseConnectorFile(text);
  if (!parsed.file) throw new Error(JSON.stringify(parsed.problems));
  const imported = await importApi('keyed', parsed.file.apis.keyed!, bytes);
  if (!imported.api) throw new Error(JSON.stringify(imported.problems));
  const result = compileConnector(parsed.file as ConnectorFile, { keyed: imported.api });
  if (!result.connector) throw new Error(JSON.stringify(result.problems));
  return result.connector;
}

describe('signing in with an API key', () => {
  test('names the account with the key sent where the file says, formatted by its expression', async () => {
    const connector = await keyedConnector({
      in: 'header',
      name: 'Authorization',
      value: "'Bearer ' + key",
    });
    const auth = apiKeyOf(connector.definition)!;
    expect(auth).toMatchObject({
      type: 'api_key',
      label: 'Keyed API token',
      help: 'Make one under Settings, API tokens.',
    });
    expect(auth.placement).toMatchObject({ in: 'header', name: 'Authorization' });
    expect(auth.placement.format('k1')).toBe('Bearer k1');
    const { fetch, requests } = provider(() =>
      jsonResponse({ id: 'acct-9', email: 'ops@acme.example' }),
    );
    expect(await auth.identify({ key: 'k1' }, fetch)).toEqual({
      subject: 'acct-9',
      label: 'ops@acme.example',
    });
    expect(requests[0]!.url).toBe('https://api.keyed.example/v1/me');
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer k1');
    // It needs no settings.
    expect(new ConnectorRegistry().add(connector.definition, {}).get('@acme/keyed')).toBeDefined();
  });

  test('or in the query', async () => {
    const connector = await keyedConnector({ in: 'query', name: 'token', value: 'key' });
    const { fetch, requests } = provider(() =>
      jsonResponse({ id: 'acct-9', email: 'ops@acme.example' }),
    );
    await apiKeyOf(connector.definition)!.identify({ key: 'k1' }, fetch);
    expect(new URL(requests[0]!.url).searchParams.get('token')).toBe('k1');
  });

  test('an answer that does not name the account is invalid_response', async () => {
    const connector = await keyedConnector({ in: 'header', name: 'X-Key', value: 'key' });
    const { fetch } = provider(() => jsonResponse({ email: 'no id' }));
    await expect(
      apiKeyOf(connector.definition)!.identify({ key: 'k1' }, fetch),
    ).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  test('the key’s value expression sees only the key', async () => {
    await expect(
      keyedConnector({ in: 'header', name: 'X-Key', value: 'input.key' }),
    ).rejects.toThrow(/Unknown variable: input/);
  });
});

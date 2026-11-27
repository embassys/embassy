import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  calendarEventsTool,
  calendarKind,
  connectorHttp,
  ConnectorError,
  ConnectorRegistry,
  declaredRefusal,
  defineCapability,
  defineConnector,
  defineKind,
  documentKind,
  emailKind,
  locationKind,
  oauth2Auth,
  type Fetch,
} from '../src/index.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake provider that records each call and answers with `reply`. */
function recording(reply: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch: Fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return reply(url, init);
  };
  return { fetch, calls };
}

const page = defineKind({
  id: 'page',
  label: 'Page',
  record: z.object({ id: z.string(), title: z.string(), text: z.string().nullable() }),
});

const searchPages = defineCapability({
  id: 'pages.search',
  toolName: 'read_pages',
  kind: 'page',
  effect: 'read',
  title: 'Read pages',
  description: 'Finds pages',
  input: z.object({
    query: z.string(),
    cursor: z.string().optional(),
    size: z.number().default(10),
  }),
  output: z.object({ pages: z.array(page.record), next: z.string().nullable() }),
  list: { records: 'pages', cursor: { input: 'cursor', output: 'next' }, pageSize: 'size' },
  approval: {
    rule: { match: 'exact', ignore: ['cursor', 'size'] },
    asks: 'wants to read your pages',
    purpose: 'Read your pages',
  },
  async run(context, input) {
    return context.http.json('https://api.notes.example/search', {
      query: { q: input.query },
      schema: z.object({ pages: z.array(page.record), next: z.string().nullable() }),
    });
  },
});

const settings = z.object({ clientId: z.string(), clientSecret: z.string() });
const notes = defineConnector({
  id: 'notes',
  displayName: 'Notes',
  kinds: ['page'],
  defines: [page],
  settings,
  auth: oauth2Auth<z.infer<typeof settings>>({
    authorizeUrl: 'https://api.notes.example/oauth/authorize',
    tokenUrl: 'https://api.notes.example/oauth/token',
    revokeUrl: 'https://api.notes.example/oauth/revoke',
    clientAuth: 'basic',
    client: (s) => ({ id: s.clientId, secret: s.clientSecret }),
    scopes: () => ['read'],
    extraParams: { owner: 'user' },
    identify: async (http) => {
      const me = await http.json('https://api.notes.example/me', {
        schema: z.object({ id: z.string(), email: z.string() }),
      });
      return { subject: me.id, label: me.email };
    },
  }),
  capabilities: [searchPages],
});

describe('kinds of data', () => {
  test("the SDK's own keep their parts: every field but id", () => {
    expect(Object.keys(calendarKind.parts)).toEqual([
      'title',
      'time',
      'status',
      'description',
      'location',
      'attendees',
      'meeting_url',
    ]);
    expect(Object.keys(emailKind.parts)).toEqual([
      'from',
      'subject',
      'received_at',
      'to',
      'cc',
      'snippet',
      'body_text',
      'body_html',
      'attachments',
    ]);
    expect(documentKind.parts).toEqual({
      title: ['title'],
      url: ['url'],
      modified_at: ['modified_at'],
      body_text: ['body_text'],
    });
    expect(Object.keys(locationKind.parts)).toEqual([
      'latitude',
      'longitude',
      'accuracy_m',
      'captured_at',
    ]);
  });

  test('a kind may group fields into parts, which must be its own', () => {
    const grouped = defineKind({
      id: 'contact',
      label: 'Contact',
      record: z.object({ id: z.string(), name: z.string(), phone: z.string(), email: z.string() }),
      parts: { name: ['name'], reach: ['phone', 'email'] },
    });
    expect(grouped.parts.reach).toEqual(['phone', 'email']);
    expect(() =>
      defineKind({
        id: 'bad',
        label: 'Bad',
        record: z.object({ a: z.string() }),
        parts: { b: ['b'] },
      }),
    ).toThrow(/names b/);
  });

  test("a connector's own kind is registered with it, once", () => {
    const registry = new ConnectorRegistry().add(notes, { clientId: 'c', clientSecret: 's' });
    expect(registry.kind('page')).toBe(page);
    expect(registry.parts('page')).toEqual({ title: ['title'], text: ['text'] });
    expect(registry.kinds().map((k) => k.id)).toEqual([
      'calendar',
      'email',
      'document',
      'location',
      'task',
      'page',
    ]);
    const again = defineKind({ id: 'page', label: 'Page', record: z.object({ id: z.string() }) });
    expect(() =>
      registry.offer({ ...notes, id: 'other', defines: [again], capabilities: [] }),
    ).toThrow(/already defined/);
    expect(() =>
      new ConnectorRegistry().offer({ ...notes, defines: [], capabilities: [] }),
    ).toThrow(/names kind page, which is not defined/);
  });
});

describe('the registry', () => {
  const base = { ...calendarEventsTool, run: async () => ({}) as never };
  const connector = (id: string, capability: object) =>
    defineConnector({
      id,
      displayName: id,
      kinds: ['calendar'],
      settings: z.object({}),
      auth: { type: 'device', answersAtOnce: false, canHold: true },
      capabilities: [capability as never],
    });

  test('refuses a capability ID served with another contract', () => {
    const registry = new ConnectorRegistry().add(connector('a', base), {});
    // Same contract, other prose: fine.
    registry.add(connector('b', { ...base, description: 'Another way to say it' }), {});
    expect(() =>
      registry.add(
        connector('c', { ...base, input: base.input.extend({ extra: z.string() }) }),
        {},
      ),
    ).toThrow(/another contract/);
    expect(() => registry.add(connector('d', { ...base, effect: 'write' }), {})).toThrow(
      /another contract/,
    );
    expect(() => registry.add(connector('e', { ...base, id: 'calendar.other' }), {})).toThrow(
      /tool read_calendar already serves calendar.events/,
    );
  });

  test('checks field references against the schemas', () => {
    const wrong = (change: object) => () =>
      new ConnectorRegistry().add(connector('x', { ...base, ...change }), {});
    expect(wrong({ list: { ...base.list, records: 'from' } })).toThrow(/is not an array/);
    expect(wrong({ list: { ...base.list, records: 'nothing' } })).toThrow(/is not an output/);
    expect(
      wrong({ list: { ...base.list, cursor: { input: 'page', output: 'next_cursor' } } }),
    ).toThrow(/list.cursor.input page is not an input/);
    expect(wrong({ list: { ...base.list, pageSize: 'size' } })).toThrow(/list.pageSize/);
    expect(
      wrong({ approval: { ...base.approval, rule: { match: 'recipients', to: 'who' } } }),
    ).toThrow(/approval.rule.to who is not an input/);
    expect(wrong({ keep: { recall: async () => ({}), opens: 'document' } })).toThrow(
      /keep.opens document is not an input/,
    );
    expect(wrong({ kind: 'email' })).toThrow(/not one of its connector's kinds/);
  });

  test('field references are also checked by the type checker', () => {
    const typed = (list: object, rule: object) =>
      defineCapability({
        ...searchPages,
        // @ts-expect-error -- the records field must be an array in the output.
        list: { records: 'next', ...list },
        approval: { ...searchPages.approval, rule: rule as never },
      });
    expect(typed).toBeTypeOf('function');
    defineCapability({
      ...searchPages,
      // @ts-expect-error -- the cursor's input field must be an input.
      list: { records: 'pages', cursor: { input: 'page', output: 'next' } },
    });
    defineCapability({
      ...searchPages,
      approval: {
        ...searchPages.approval,
        // @ts-expect-error -- an approval rule names input fields.
        rule: { match: 'exact', ignore: ['pages'] },
      },
    });
  });

  test('makes the capability map once, and again after a change', () => {
    const registry = new ConnectorRegistry().add(connector('a', base), {});
    const first = registry.capabilities();
    expect(registry.capabilities()).toBe(first);
    registry.add(notes, { clientId: 'c', clientSecret: 's' });
    expect(registry.capabilities()).not.toBe(first);
    expect([...registry.capabilities().keys()]).toEqual(['calendar.events', 'pages.search']);
  });

  test('a brokered connector is configured without settings', () => {
    const registry = new ConnectorRegistry().brokered(notes);
    expect(registry.get('notes')).toMatchObject({ settings: undefined, brokered: true });
    expect(registry.serving('pages.search')).toHaveLength(1);
  });
});

describe('oauth2Auth', () => {
  const values = { clientId: 'client-1', clientSecret: 'secret 1' };

  test('asks for consent with the extra parameters, then PKCE and OAuth’s own, which none replaces', () => {
    const url = new URL(
      notes.auth.authorizeUrl({
        settings: values,
        redirectUri: 'https://t.example/cb',
        state: 's',
        codeChallenge: 'c',
        kinds: ['page'],
      }),
    );
    expect([...url.searchParams]).toEqual([
      ['owner', 'user'],
      ['client_id', 'client-1'],
      ['redirect_uri', 'https://t.example/cb'],
      ['response_type', 'code'],
      ['scope', 'read'],
      ['state', 's'],
      ['code_challenge', 'c'],
      ['code_challenge_method', 'S256'],
    ]);
  });

  test('exchanges a code with the client in Basic auth, and names the account with its token', async () => {
    const { fetch, calls } = recording((url) =>
      url.pathname === '/me'
        ? json({ id: 'u1', email: 'ann@example.com' })
        : json({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600, scope: 'read write' }),
    );
    const tokens = await notes.auth.exchange(
      { settings: values, redirectUri: 'https://t.example/cb', code: 'k', codeVerifier: 'v' },
      fetch,
    );
    expect(tokens).toMatchObject({
      accessToken: 'a1',
      refreshToken: 'r1',
      scopes: ['read', 'write'],
    });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('authorization')).toBe(`Basic ${btoa('client-1:secret%201')}`);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'k',
      code_verifier: 'v',
      redirect_uri: 'https://t.example/cb',
    });
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(await notes.auth.identify({ accessToken: 'a1' }, fetch)).toEqual({
      subject: 'u1',
      label: 'ann@example.com',
    });
    expect(new Headers(calls[1]!.init.headers).get('authorization')).toBe('Bearer a1');
  });

  test('tokens expire by the server’s clock when it gives one', async () => {
    const { fetch } = recording(() =>
      json({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600, scope: 'read' }),
    );
    const now = new Date('2030-01-01T00:00:00Z');
    const exchanged = await notes.auth.exchange(
      { settings: values, redirectUri: 'https://t.example/cb', code: 'k', codeVerifier: 'v', now },
      fetch,
    );
    expect(exchanged.expiresAt?.toISOString()).toBe('2030-01-01T01:00:00.000Z');
    const refreshed = await notes.auth.refresh(
      { settings: values, refreshToken: 'r1', now },
      fetch,
    );
    expect(refreshed.expiresAt?.toISOString()).toBe('2030-01-01T01:00:00.000Z');
  });

  test('a refresh posts the refresh token, then the connector’s own fields', async () => {
    const withScope = defineConnector({
      ...notes,
      auth: oauth2Auth<z.infer<typeof settings>>({
        authorizeUrl: 'https://api.notes.example/oauth/authorize',
        tokenUrl: 'https://api.notes.example/oauth/token',
        client: (s) => ({ id: s.clientId, secret: s.clientSecret }),
        scopes: () => ['read'],
        refreshParams: { scope: 'read offline' },
        identify: async () => ({ subject: 'u1', label: 'u1' }),
      }),
    });
    const { fetch, calls } = recording(() => json({ access_token: 'a2', refresh_token: 'r2' }));
    const refreshed = await withScope.auth.refresh({ settings: values, refreshToken: 'r1' }, fetch);
    expect(refreshed).toMatchObject({ accessToken: 'a2', refreshToken: 'r2' });
    expect([...new URLSearchParams(calls[0]!.init.body as string)]).toEqual([
      ['grant_type', 'refresh_token'],
      ['refresh_token', 'r1'],
      ['scope', 'read offline'],
      ['client_id', 'client-1'],
      ['client_secret', 'secret 1'],
    ]);
  });

  test('a provider with comma-separated scopes gets and reads them that way', async () => {
    const commas = oauth2Auth<z.infer<typeof settings>>({
      authorizeUrl: 'https://api.notes.example/oauth/authorize',
      tokenUrl: 'https://api.notes.example/oauth/token',
      client: (s) => ({ id: s.clientId, secret: s.clientSecret }),
      scopes: () => ['read', 'write'],
      scopeSeparator: ',',
      identify: async () => ({ subject: 'u1', label: 'u1' }),
    });
    const url = new URL(
      commas.authorizeUrl({
        settings: values,
        redirectUri: 'https://t.example/cb',
        state: 's',
        codeChallenge: 'c',
        kinds: ['page'],
      }),
    );
    expect(url.searchParams.get('scope')).toBe('read,write');
    const { fetch } = recording(() =>
      json({ access_token: 'a1', refresh_token: 'r1', scope: 'read,write' }),
    );
    const tokens = await commas.refresh({ settings: values, refreshToken: 'r0' }, fetch);
    expect(tokens.scopes).toEqual(['read', 'write']);
  });

  test('a refused refresh is reconnect_required; revoking an expired token is done', async () => {
    const refused = recording(() => json({ error: 'invalid_grant' }, 400));
    await expect(
      notes.auth.refresh({ settings: values, refreshToken: 'r1' }, refused.fetch),
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
    const gone = recording(() => json({ error: 'invalid_token' }, 400));
    await expect(notes.auth.revoke!({ token: 'r1' }, gone.fetch)).resolves.toBeUndefined();
    const down = recording(() => json({}, 503));
    await expect(notes.auth.revoke!({ token: 'r1' }, down.fetch)).rejects.toMatchObject({
      reason: 'temporarily_unavailable',
    });
  });
});

describe('the HTTP client', () => {
  test('adds the token, follows no redirect and checks the answer', async () => {
    const { fetch, calls } = recording(() => json({ pages: [], next: null }));
    const http = connectorHttp({ fetch, token: async () => 't1' });
    expect(
      await http.json('https://api.notes.example/search', {
        query: { q: 'plans', tag: ['a', 'b'], skip: undefined },
        schema: z.object({ pages: z.array(z.unknown()), next: z.null() }),
      }),
    ).toEqual({ pages: [], next: null });
    expect(calls[0]!.url.search).toBe('?q=plans&tag=a&tag=b');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer t1');
    await expect(
      http.json('https://api.notes.example/x', {
        schema: z.object({ id: z.string() }),
        what: 'x.get',
      }),
    ).rejects.toMatchObject({ reason: 'invalid_response', detail: 'x.get' });
  });

  test("the connector's reading of an error comes first, then the default", async () => {
    const mapError = (_response: Response, body: { json: unknown }) =>
      (body.json as { code?: string } | null)?.code === 'not_shared'
        ? new ConnectorError('refused', { code: 'notes.not_shared', message: 'share it first' })
        : null;
    const answer = (status: number, body: unknown) =>
      connectorHttp({ fetch: async () => json(body, status), mapError }).json('https://x.example');
    await expect(answer(400, { code: 'not_shared' })).rejects.toMatchObject({
      reason: 'notes.not_shared',
      refused: true,
      detail: 'share it first',
    });
    await expect(answer(401, {})).rejects.toMatchObject({ reason: 'reconnect_required' });
    await expect(answer(404, {})).rejects.toMatchObject({ reason: 'upstream_error' });
  });

  test('bytes come within the same cap', async () => {
    const http = connectorHttp({ fetch: async () => new Response(new Uint8Array([1, 2, 3])) });
    expect([...(await http.bytes('https://x.example'))]).toEqual([1, 2, 3]);
    await expect(http.bytes('https://x.example', { maxBytes: 2 })).rejects.toMatchObject({
      reason: 'response_too_large',
    });
  });
});

describe('errors', () => {
  test("a connector's refusal carries its code as the reason", () => {
    const error = new ConnectorError('refused', { code: 'notion.workspace_not_shared' });
    expect(error.reason).toBe('notion.workspace_not_shared');
    expect(
      new ConnectorError('refused', { code: declaredRefusal('calendar_declined') }).reason,
    ).toBe('calendar_declined');
    expect(() => new ConnectorError('refused', { code: 'Not A Code' as never })).toThrow();
    expect(new ConnectorError('rate_limited', 'slow', { retryAfter: 5 })).toMatchObject({
      reason: 'rate_limited',
      refused: false,
      detail: 'slow',
      retryAfter: 5,
    });
  });
});

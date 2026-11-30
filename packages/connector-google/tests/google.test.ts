import { ConnectorError, ConnectorRegistry, type Fetch } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { google, googleAuth, googleSettings, type GoogleSettings } from '../src/index.ts';

const settings: GoogleSettings = {
  clientId: 'abc.apps.googleusercontent.com',
  clientSecret: 'secret',
};
const NOW = new Date('2026-10-17T12:00:00Z');

type Call = { url: URL; init: RequestInit | undefined };

function fakeFetch(...responses: Response[]) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    calls.push({ url: new URL(input instanceof Request ? input.url : input), init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/**
 * The calendar list refused, as for an account connected before Embassys
 * asked for `calendar.calendarlist.readonly`: a read covers the main calendar.
 */
const noList = () =>
  json({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, 403);

const context = (fetch: Fetch, bindings?: Record<string, unknown>) =>
  testContext({
    connector: google,
    settings,
    fetch,
    account: { subject: '1234', label: 'owner@example.com' },
    accessToken: 'access-1',
    now: NOW,
    ...(bindings ? { bindings } : {}),
  });

const calendar = google.capabilities.find((c) => c.id === 'calendar.events')!;

describe('registry', () => {
  test('validates settings', () => {
    expect(() =>
      new ConnectorRegistry().add(google, { clientId: 'nope', clientSecret: 'x' }),
    ).toThrow(/misconfigured/);
    const registry = new ConnectorRegistry().add(google, settings);
    expect([...registry.capabilities().keys()]).toEqual([
      'calendar.events',
      'calendar.write',
      'calendar.update',
      'email.search',
      'email.send',
      'docs.search',
      'docs.write',
    ]);
    expect(registry.serving('calendar.events').map((c) => c.definition.id)).toEqual(['google']);
  });

  test('serves Gmail changes only while the settings turn them on (D261)', () => {
    const on = new ConnectorRegistry().add(google, { ...settings, gmailChanges: 'true' });
    expect(on.get('google')!.settings).toMatchObject({ gmailChanges: true });
    expect([...on.capabilities().keys()]).toContain('email.update');
    expect(on.serving('email.update').map((c) => c.definition.id)).toEqual(['google']);
    for (const off of [
      new ConnectorRegistry().add(google, settings),
      new ConnectorRegistry().add(google, { ...settings, gmailChanges: false }),
      new ConnectorRegistry().offer(google),
    ]) {
      expect([...off.capabilities().keys()]).not.toContain('email.update');
      expect(off.serving('email.update')).toEqual([]);
    }
    // Its contract is the same whether served or not.
    expect(google.capabilities.find((c) => c.id === 'email.update')?.toolName).toBe('update_email');
  });
});

describe('oauth', () => {
  test('asks for gmail.modify only while Gmail changes are on (D261)', () => {
    const scopes = (given: GoogleSettings, kinds: ('calendar' | 'email' | 'document')[]) =>
      new URL(
        googleAuth.authorizeUrl({
          settings: given,
          redirectUri: 'https://t.example/cb',
          state: 's1',
          codeChallenge: 'c1',
          kinds,
        }),
      ).searchParams
        .get('scope')!
        .split(' ');
    const modify = 'https://www.googleapis.com/auth/gmail.modify';
    expect(scopes(settings, ['calendar', 'email'])).not.toContain(modify);
    expect(scopes({ ...settings, gmailChanges: true }, ['calendar', 'email'])).toContain(modify);
    expect(scopes({ ...settings, gmailChanges: true }, ['calendar'])).not.toContain(modify);
  });

  test('authorize URL asks for offline access with PKCE', () => {
    const url = new URL(
      googleAuth.authorizeUrl({
        settings,
        redirectUri: 'https://t.example/cb',
        state: 's1',
        codeChallenge: 'c1',
        kinds: ['calendar', 'email', 'document'],
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: settings.clientId,
      redirect_uri: 'https://t.example/cb',
      response_type: 'code',
      state: 's1',
      code_challenge: 'c1',
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'select_account consent',
    });
    expect(url.searchParams.get('scope')).toBe(
      'openid email https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
    );
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
  });

  test('a deployment can name its own consent page, which gets the same query', () => {
    const url = new URL(
      googleAuth.authorizeUrl({
        settings: { ...settings, authorizeUrl: 'https://consent.example.com/authorize' },
        redirectUri: 'https://t.example/cb',
        state: 's1',
        codeChallenge: 'c1',
        kinds: ['email'],
      }),
    );
    expect(url.origin + url.pathname).toBe('https://consent.example.com/authorize');
    expect(url.searchParams.get('state')).toBe('s1');
    expect(url.searchParams.get('redirect_uri')).toBe('https://t.example/cb');
    expect(
      googleSettings.safeParse({ ...settings, authorizeUrl: 'http://x.example' }).success,
    ).toBe(false);
  });

  test('connecting one kind of data asks only for its scopes', () => {
    const url = new URL(
      googleAuth.authorizeUrl({
        settings,
        redirectUri: 'https://t.example/cb',
        state: 's1',
        codeChallenge: 'c1',
        kinds: ['email'],
      }),
    );
    expect(url.searchParams.get('scope')).toBe(
      'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
    );
    expect(googleAuth.scopes!(['document'])).toEqual([
      'openid',
      'email',
      'https://www.googleapis.com/auth/documents',
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/drive.file',
    ]);
  });

  test('exchange posts the verifier and parses tokens', async () => {
    const { fetch, calls } = fakeFetch(
      json({
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 3600,
        scope: 'openid https://www.googleapis.com/auth/calendar.readonly',
      }),
    );
    const before = Date.now();
    const result = await googleAuth.exchange(
      { settings, redirectUri: 'https://t.example/cb', code: 'code', codeVerifier: 'v' },
      fetch,
    );
    expect(result.accessToken).toBe('a');
    expect(result.refreshToken).toBe('r');
    expect(result.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(googleAuth.checkScopes!(result.scopes, ['calendar', 'email', 'document'])).toBeNull();
    const body = new URLSearchParams(calls[0]!.init!.body as string);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('v');
    expect(body.get('client_secret')).toBe('secret');
  });

  test('refresh without a new refresh token keeps null; invalid_grant asks to reconnect', async () => {
    const ok = fakeFetch(json({ access_token: 'b', expires_in: 10 }));
    expect(
      (await googleAuth.refresh({ settings, refreshToken: 'r' }, ok.fetch)).refreshToken,
    ).toBeNull();
    const bad = fakeFetch(
      json(
        { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
        400,
      ),
    );
    await expect(
      googleAuth.refresh({ settings, refreshToken: 'r' }, bad.fetch),
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
  });

  test('identify uses the stable subject', async () => {
    const { fetch, calls } = fakeFetch(json({ sub: '1234', email: 'owner@example.com' }));
    expect(await googleAuth.identify({ accessToken: 'a' }, fetch)).toEqual({
      subject: '1234',
      label: 'owner@example.com',
    });
    expect(new Headers(calls[0]!.init!.headers).get('authorization')).toBe('Bearer a');
  });

  test('missing the read scope of what was asked for is refused', () => {
    expect(googleAuth.checkScopes!(['openid', 'email'], ['calendar', 'email'])).toMatch(
      /Calendar access/,
    );
    expect(googleAuth.checkScopes!(['openid', 'email'], ['email'])).toMatch(/Gmail access/);
    expect(
      googleAuth.checkScopes!(['https://www.googleapis.com/auth/gmail.readonly'], ['email']),
    ).toBeNull();
  });

  test('a broader scope granted before covers the narrower one Google then leaves out', () => {
    const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
    expect(googleAuth.checkScopes!([scope('calendar.events.readonly')], ['calendar'])).toBeNull();
    expect(googleAuth.checkScopes!([scope('calendar.readonly')], ['calendar'])).toBeNull();
    expect(googleAuth.checkScopes!([scope('drive')], ['document'])).toBeNull();
    // Adding events alone is not reading them.
    expect(googleAuth.checkScopes!([scope('calendar.events.owned')], ['calendar'])).toMatch(
      /Calendar access/,
    );
    expect(googleAuth.checkScopes!([scope('drive.readonly')], ['document'])).toMatch(
      /Google Docs access/,
    );
  });
});

describe('calendar.events', () => {
  test('lists the primary calendar for the next 30 days by default', async () => {
    const { fetch, calls } = fakeFetch(
      noList(),
      json({
        nextPageToken: 'page-2',
        timeZone: 'Europe/Berlin',
        summary: 'Work',
        items: [
          {
            id: 'e1',
            status: 'confirmed',
            summary: 'Standup',
            start: { dateTime: '2026-10-18T09:00:00+01:00', timeZone: 'Europe/London' },
            end: { dateTime: '2026-10-18T09:15:00+01:00', timeZone: 'Europe/London' },
            attendees: [
              { email: 'B@Example.com' },
              { email: 'a@example.com' },
              { email: 'b@example.com' },
              {},
            ],
            hangoutLink: 'https://meet.google.com/abc-defg-hij',
          },
          { id: 'e2', start: { date: '2026-10-20' }, end: { date: '2026-10-21' }, status: 'weird' },
          { id: 'e3', status: 'cancelled' },
        ],
      }),
    );
    const result = await calendar.run(context(fetch), calendar.input.parse({ show_titles: true }));
    const url = calls[1]!.url;
    expect(url.pathname).toBe('/calendar/v3/calendars/primary/events');
    expect(url.searchParams.get('timeMin')).toBe('2026-10-17T12:00:00.000Z');
    expect(url.searchParams.get('timeMax')).toBe('2026-11-16T12:00:00.000Z');
    expect(url.searchParams.get('singleEvents')).toBe('true');
    expect(url.searchParams.get('orderBy')).toBe('startTime');
    expect(url.searchParams.get('maxResults')).toBe('25');
    expect(new Headers(calls[1]!.init!.headers).get('authorization')).toBe('Bearer access-1');
    expect(calendar.output.parse(result)).toEqual({
      from: '2026-10-17T12:00:00.000Z',
      to: '2026-11-16T12:00:00.000Z',
      next_cursor: 'page-2',
      events: [
        {
          id: 'e1',
          title: 'Standup',
          time: {
            kind: 'timed',
            start: '2026-10-18T08:00:00.000Z',
            end: '2026-10-18T08:15:00.000Z',
            timezone: 'Europe/London',
          },
          status: 'confirmed',
          description: null,
          location: null,
          attendees: ['a@example.com', 'b@example.com'],
          meeting_url: 'https://meet.google.com/abc-defg-hij',
          // The calendar it is on, named by the page (no colour: D238).
          calendar: { id: 'primary', name: 'Work', color: null },
        },
        {
          id: 'e2',
          title: null,
          time: {
            kind: 'all_day',
            start_date: '2026-10-20',
            end_date: '2026-10-21',
            timezone: 'Europe/Berlin',
          },
          status: 'confirmed',
          description: null,
          location: null,
          attendees: [],
          meeting_url: null,
          calendar: { id: 'primary', name: 'Work', color: null },
        },
      ],
    });
    expect(url.searchParams.get('fields')).toMatch(/^nextPageToken,timeZone,summary,items\(/);
  });

  test('busy times name no calendar, and Google is not asked for its name', async () => {
    const { fetch, calls } = fakeFetch(
      noList(),
      json({
        timeZone: 'Europe/Berlin',
        summary: 'Therapy',
        items: [
          {
            id: 'e1',
            start: { dateTime: '2026-10-18T09:00:00Z' },
            end: { dateTime: '2026-10-18T10:00:00Z' },
          },
        ],
      }),
    );
    const result = await calendar.run(context(fetch), calendar.input.parse({ show_titles: false }));
    expect(calls[1]!.url.searchParams.get('fields')).not.toContain('summary');
    expect(JSON.stringify(result)).not.toContain('Therapy');
    expect((result as { events: object[] }).events[0]).not.toHaveProperty('calendar');
  });

  test('passes the cursor and page size through, and no text search (the contract has none)', async () => {
    const { fetch, calls } = fakeFetch(noList(), json({ items: [] }));
    const input = calendar.input.parse({
      show_titles: true,
      from: '2026-10-20T00:00:00Z',
      to: '2026-10-21T00:00:00Z',
      cursor: 'c',
      page_size: 5,
    });
    expect(await calendar.run(context(fetch), input)).toMatchObject({
      events: [],
      next_cursor: null,
    });
    expect(calls[1]!.url.searchParams.get('q')).toBeNull();
    expect(calls[1]!.url.searchParams.get('pageToken')).toBe('c');
    expect(calls[1]!.url.searchParams.get('maxResults')).toBe('5');
  });

  test('reads a window over 30 days from its start for 30 days, and refuses one backwards', async () => {
    const { fetch, calls } = fakeFetch(noList(), json({ items: [] }));
    const long = calendar.input.parse({
      show_titles: true,
      from: '2026-10-01T00:00:00Z',
      to: '2026-11-15T00:00:00Z',
    });
    expect(await calendar.run(context(fetch), long)).toMatchObject({
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-31T00:00:00.000Z',
    });
    expect(calls[1]!.url.searchParams.get('timeMax')).toBe('2026-10-31T00:00:00.000Z');
    const backwards = calendar.input.parse({
      show_titles: true,
      from: '2026-10-02T00:00:00Z',
      to: '2026-10-01T00:00:00Z',
    });
    await expect(calendar.run(context(fetch), backwards)).rejects.toMatchObject({
      reason: 'invalid_input',
    });
    expect(() => calendar.input.parse({ show_titles: true, from: '2026-10-02' })).toThrow();
    expect(() => calendar.input.parse({})).toThrow();
  });

  test.each([
    [401, { error: { code: 401, status: 'UNAUTHENTICATED' } }, 'reconnect_required'],
    [
      403,
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      'insufficient_scope',
    ],
    [403, { error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } }, 'rate_limited'],
    [429, {}, 'rate_limited'],
    [500, {}, 'temporarily_unavailable'],
    [400, {}, 'upstream_error'],
  ])('maps HTTP %i to %s', async (status, body, reason) => {
    const { fetch } = fakeFetch(noList(), json(body, status));
    const error = await calendar
      .run(context(fetch), calendar.input.parse({ show_titles: true }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ reason });
  });

  test('busy times only: Google sends no titles and none are returned', async () => {
    const { fetch, calls } = fakeFetch(
      noList(),
      json({
        items: [
          {
            id: 'e1',
            status: 'tentative',
            summary: 'Doctor',
            start: { dateTime: '2026-10-18T09:00:00+01:00' },
            end: { dateTime: '2026-10-18T10:00:00+01:00' },
          },
        ],
      }),
    );
    const result = await calendar.run(context(fetch), calendar.input.parse({ show_titles: false }));
    expect(calls[1]!.url.searchParams.get('fields')).toBe(
      'nextPageToken,timeZone,items(id,status,start,end)',
    );
    // The busy-only fields, time and status, and the ID the kept read needs,
    // which the core removes before the result leaves (D39).
    expect(calendar.list!.hidden!({ show_titles: false })).toEqual(['id']);
    expect(calendar.list!.hidden!({ show_titles: true })).toEqual([]);
    expect(result.events).toEqual([
      {
        id: 'e1',
        time: {
          kind: 'timed',
          start: '2026-10-18T08:00:00.000Z',
          end: '2026-10-18T09:00:00.000Z',
          timezone: 'UTC',
        },
        status: 'tentative',
      },
    ]);
  });

  test('approval covers the range and whether titles are shown', () => {
    expect(calendar.approval.rule).toEqual({
      match: 'window',
      from: 'from',
      to: 'to',
      maxDays: 30,
      titles: 'show_titles',
    });
  });

  test('rejects malformed responses', async () => {
    const { fetch } = fakeFetch(noList(), json({ items: [{ nope: true }] }));
    await expect(
      calendar.run(context(fetch), calendar.input.parse({ show_titles: true })),
    ).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  describe('kept by ID', () => {
    const event = (id: string, summary: string) => ({
      id,
      status: 'confirmed',
      summary,
      start: { dateTime: '2026-10-18T09:00:00Z' },
      end: { dateTime: '2026-10-18T10:00:00Z' },
    });
    /** A fake Calendar: the range lists `events`, and each one reads by its ID. */
    function fakeCalendar(events: Record<string, object>) {
      const urls: URL[] = [];
      const fetch = async (input: Request | string | URL) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith('/calendarList')) return noList();
        urls.push(url);
        const id = /\/events\/([^/]+)$/.exec(url.pathname)?.[1];
        if (!id)
          return json({ timeZone: 'Europe/Berlin', summary: 'Home', items: Object.values(events) });
        const found = events[decodeURIComponent(id)];
        return found ? json(found) : json({ error: { code: 404 } }, 404);
      };
      return { fetch, urls };
    }
    const input = calendar.input.parse({
      from: '2026-10-18T00:00:00Z',
      to: '2026-10-19T00:00:00Z',
      show_titles: true,
    });

    test('a follow reads the same events again by their IDs, never the range', async () => {
      const events: Record<string, object> = {
        e1: event('e1', 'Standup'),
        e2_20261018T090000Z: event('e2_20261018T090000Z', 'Weekly'),
      };
      const { fetch, urls } = fakeCalendar(events);
      const first = await calendar.run(context(fetch), input);
      urls.length = 0;
      const again = await calendar.keep!.recall(context(fetch), input, {
        ids: ['e1', 'e2_20261018T090000Z'],
        full: [],
      });
      // Events that name no zone take the calendar's, as the listing gave it,
      // and every event names the calendar as the listing did.
      expect(again).toEqual({ ...first, next_cursor: null });
      expect((again as { events: unknown[] }).events[0]).toMatchObject({
        time: { timezone: 'Europe/Berlin' },
        calendar: { id: 'primary', name: 'Home', color: null },
      });
      // The zone and name come from one event page (reading events allows it), never `calendars.get`.
      expect(urls.map((u) => u.pathname).sort()).toEqual([
        '/calendar/v3/calendars/primary/events',
        '/calendar/v3/calendars/primary/events/e1',
        '/calendar/v3/calendars/primary/events/e2_20261018T090000Z',
      ]);
      const zone = urls.find((u) => u.pathname.endsWith('/events'))!;
      expect(zone.searchParams.get('fields')).toBe('timeZone,summary');
      expect(zone.searchParams.get('maxResults')).toBe('1');
    });

    test('busy times read again ask Google for times only', async () => {
      const { fetch, urls } = fakeCalendar({ e1: event('e1', 'Secret') });
      const busy = calendar.input.parse({ ...input, show_titles: false });
      const again = (await calendar.keep!.recall(context(fetch), busy, {
        ids: ['e1'],
        full: [],
      })) as { events: Record<string, unknown>[] };
      expect(Object.keys(again.events[0]!).sort()).toEqual(['id', 'status', 'time']);
      expect(urls[0]!.searchParams.get('fields')).toBe('id,status,start,end');
    });

    test('an event deleted or cancelled since no longer reads the same', async () => {
      const { fetch } = fakeCalendar({ e1: { ...event('e1', 'Standup'), status: 'cancelled' } });
      const again = (await calendar.keep!.recall(context(fetch), input, {
        ids: ['e1', 'gone'],
        full: [],
      })) as { events: { id: string; status: string }[] };
      expect(again.events).toEqual([expect.objectContaining({ id: 'e1', status: 'cancelled' })]);
    });

    test('an id that is not one (`.`, `..`, with `/`) is left out and never asked for', async () => {
      const { fetch, urls } = fakeCalendar({ e1: event('e1', 'Standup') });
      const again = (await calendar.keep!.recall(context(fetch), input, {
        ids: ['e1', '..', '.', 'a/b'],
        full: [],
      })) as { events: { id: string }[] };
      expect(again.events.map((e) => e.id)).toEqual(['e1']);
      expect(urls.map((u) => u.pathname).filter((p) => p.includes('/events/'))).toEqual([
        '/calendar/v3/calendars/primary/events/e1',
      ]);
    });
  });
});

describe('calendar.events over every calendar (D242)', () => {
  const TEAM = 'team@group.calendar.google.com';
  const at = (id: string, hour: number, summary = id) => ({
    id,
    status: 'confirmed',
    summary,
    start: { dateTime: `2026-10-18T${String(hour).padStart(2, '0')}:00:00Z` },
    end: { dateTime: `2026-10-18T${String(hour).padStart(2, '0')}:30:00Z` },
  });
  /** A Google with the main calendar and Team, each paged two events at a time. */
  function twoCalendars(main: object[], team: object[]) {
    const urls: URL[] = [];
    const fetch = async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.pathname === '/calendar/v3/users/me/calendarList')
        return json({
          items: [
            { id: TEAM, summary: 'Team', summaryOverride: 'Our team', backgroundColor: '#F83A22' },
            {
              id: 'owner@example.com',
              summary: 'owner@example.com',
              primary: true,
              backgroundColor: '#9fe1e7',
            },
          ],
        });
      const match = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(
        url.pathname,
      )!;
      const all = decodeURIComponent(match[1]!) === 'primary' ? main : team;
      if (match[2]) {
        const found = all.find((e) => (e as { id: string }).id === decodeURIComponent(match[2]!));
        return found ? json(found) : json({ error: { code: 404 } }, 404);
      }
      const start = Number(url.searchParams.get('pageToken') ?? 0);
      const size = Number(url.searchParams.get('maxResults'));
      const items = all.slice(start, start + size);
      return json({
        timeZone: 'UTC',
        items,
        ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}),
      });
    };
    return { fetch, urls };
  }
  const input = (more: Record<string, unknown> = {}) =>
    calendar.input.parse({
      from: '2026-10-18T00:00:00Z',
      to: '2026-10-19T00:00:00Z',
      show_titles: true,
      ...more,
    });

  test('reads every calendar, in order of start, each event naming its calendar and colour', async () => {
    const { fetch, urls } = twoCalendars([at('m1', 8), at('m2', 11)], [at('t1', 9), at('m1', 10)]);
    const result = (await calendar.run(context(fetch), input())) as {
      events: { id: string; calendar: object }[];
      next_cursor: string | null;
    };
    expect(result.events.map((e) => e.id)).toEqual([
      'm1',
      `t1@${TEAM}`,
      // The same provider ID on another calendar is another event.
      `m1@${TEAM}`,
      'm2',
    ]);
    expect(result.events[0]!.calendar).toEqual({
      id: 'primary',
      name: 'owner@example.com',
      color: '#9fe1e7',
    });
    expect(result.events[1]!.calendar).toEqual({ id: TEAM, name: 'Our team', color: '#f83a22' });
    expect(result.next_cursor).toBeNull();
    const list = urls.find((u) => u.pathname.endsWith('/calendarList'))!;
    expect(list.searchParams.get('minAccessRole')).toBe('reader');
  });

  test('pages over both calendars without losing or repeating an event', async () => {
    const main = [at('m1', 1), at('m2', 4), at('m3', 5), at('m4', 9)];
    const team = [at('t1', 2), at('t2', 3), at('t3', 6), at('t4', 7), at('t5', 8)];
    const { fetch } = twoCalendars(main, team);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = (await calendar.run(
        context(fetch),
        input({ page_size: 2, ...(cursor ? { cursor } : {}) }),
      )) as {
        events: { id: string }[];
        next_cursor: string | null;
      };
      expect(page.events.length).toBeLessThanOrEqual(2);
      seen.push(...page.events.map((e) => e.id.split('@')[0]!));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(['m1', 't1', 't2', 'm2', 'm3', 't3', 't4', 't5', 'm4']);
  });

  test('a cursor it did not give is refused', async () => {
    const { fetch } = twoCalendars([], []);
    await expect(
      calendar.run(context(fetch), input({ cursor: 'm1.not-json' })),
    ).rejects.toMatchObject({
      reason: 'invalid_input',
    });
  });

  test('a follow reads each event again on its own calendar', async () => {
    const { fetch, urls } = twoCalendars([at('m1', 8)], [at('t1', 9)]);
    const first = await calendar.run(context(fetch), input());
    urls.length = 0;
    const again = await calendar.keep!.recall(context(fetch), input(), {
      ids: ['m1', `t1@${TEAM}`],
      full: [],
    });
    expect(again).toEqual({ ...first, next_cursor: null });
    expect(
      urls
        .map((u) => u.pathname)
        .filter((p) => p.includes('/events/'))
        .sort(),
    ).toEqual([
      '/calendar/v3/calendars/primary/events/m1',
      `/calendar/v3/calendars/${encodeURIComponent(TEAM)}/events/t1`,
    ]);
  });

  test('an approval no longer chooses the calendar a read covers', () => {
    expect(calendar.bindings ?? []).toEqual([]);
    const write = google.capabilities.find((c) => c.id === 'calendar.write')!;
    expect(write.bindings!.map((b) => b.name)).toEqual(['calendars', 'send_updates']);
  });
});

describe('calendar.write', () => {
  const write = google.capabilities.find((c) => c.id === 'calendar.write')!;

  test('shows the owner the event before they confirm it', () => {
    expect(
      write.approval.preview!({
        from: '2026-10-20T10:00:00+01:00',
        to: '2026-10-20T11:00:00+01:00',
      }),
    ).toEqual([
      { label: 'Title', value: 'Busy' },
      { label: 'From', value: '2026-10-20T10:00:00+01:00' },
      { label: 'To', value: '2026-10-20T11:00:00+01:00' },
      { label: 'Time zone', value: 'UTC' },
    ]);
    expect(
      write.approval.preview!({
        title: 'Lunch',
        description: 'Upstairs',
        timezone: 'Europe/London',
      }),
    ).toContainEqual({ label: 'Description', value: 'Upstairs' });
  });

  test('adds an event to the primary calendar, inviting nobody, by default', async () => {
    const { fetch, calls } = fakeFetch(
      json({
        id: 'new1',
        status: 'confirmed',
        htmlLink: 'https://www.google.com/calendar/event?eid=new1',
        summary: 'Busy',
        start: { dateTime: '2026-10-20T10:00:00+01:00' },
        end: { dateTime: '2026-10-20T11:00:00+01:00' },
        organizer: { email: 'owner@example.com' },
      }),
    );
    const input = write.input.parse({
      from: '2026-10-20T10:00:00+01:00',
      to: '2026-10-20T11:00:00+01:00',
      timezone: 'Europe/London',
    });
    const result = await write.run(context(fetch), input);
    const call = calls[0]!;
    expect(call.init!.method).toBe('POST');
    expect(call.url.pathname).toBe('/calendar/v3/calendars/primary/events');
    expect(call.url.searchParams.get('sendUpdates')).toBe('none');
    expect(JSON.parse(call.init!.body as string)).toEqual({
      summary: 'Busy',
      start: { dateTime: '2026-10-20T10:00:00+01:00', timeZone: 'Europe/London' },
      end: { dateTime: '2026-10-20T11:00:00+01:00', timeZone: 'Europe/London' },
    });
    expect(write.output.parse(result)).toMatchObject({
      status: 'created',
      event_id: 'new1',
      event: {
        id: 'new1',
        title: 'Busy',
        time: {
          kind: 'timed',
          start: '2026-10-20T09:00:00.000Z',
          end: '2026-10-20T10:00:00.000Z',
          timezone: 'Europe/London',
        },
      },
    });
  });

  test('adds it to the calendar the owner chose, sending invitations when they chose to', async () => {
    const { fetch, calls } = fakeFetch(
      json({
        id: 'new2',
        status: 'confirmed',
        start: { dateTime: '2026-10-20T10:00:00Z' },
        end: { dateTime: '2026-10-20T11:00:00Z' },
      }),
    );
    const input = write.input.parse({ from: '2026-10-20T10:00:00Z', to: '2026-10-20T11:00:00Z' });
    await write.run(
      context(fetch, { calendars: ['team@group.calendar.google.com'], send_updates: 'all' }),
      input,
    );
    expect(calls[0]!.url.pathname).toBe(
      '/calendar/v3/calendars/team%40group.calendar.google.com/events',
    );
    expect(calls[0]!.url.searchParams.get('sendUpdates')).toBe('all');
    expect(write.bindings?.map((b) => b.name)).toEqual(['calendars', 'send_updates']);
  });

  test('refuses a chosen calendar whose id is `.`, `..` or has `/`, before asking Google', async () => {
    const input = write.input.parse({ from: '2026-10-20T10:00:00Z', to: '2026-10-20T11:00:00Z' });
    for (const id of ['.', '..', 'a/b']) {
      const { fetch, calls } = fakeFetch();
      const chosen = { calendars: [id], send_updates: 'none' };
      await expect(write.run(context(fetch, chosen), input)).rejects.toMatchObject({
        reason: 'calendar_invalid',
      });
      expect(calls).toEqual([]);
    }
  });

  test('passes title and description; refuses bad times and zones', async () => {
    const { fetch, calls } = fakeFetch(
      json({
        id: 'new2',
        summary: 'Lunch',
        start: { dateTime: '2026-10-20T12:00:00Z' },
        end: { dateTime: '2026-10-20T13:00:00Z' },
      }),
    );
    await write.run(
      context(fetch),
      write.input.parse({
        from: '2026-10-20T12:00:00Z',
        to: '2026-10-20T13:00:00Z',
        title: 'Lunch',
        description: 'With Bob',
      }),
    );
    expect(JSON.parse(calls[0]!.init!.body as string)).toMatchObject({
      summary: 'Lunch',
      description: 'With Bob',
      start: { timeZone: 'UTC' },
    });
    await expect(
      write.run(
        context(fetch),
        write.input.parse({ from: '2026-10-20T13:00:00Z', to: '2026-10-20T12:00:00Z' }),
      ),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    expect(() =>
      write.input.parse({
        from: '2026-10-20T12:00:00Z',
        to: '2026-10-20T13:00:00Z',
        timezone: 'Mars/Olympus',
      }),
    ).toThrow();
    expect(() => write.input.parse({ from: '2026-10-20', to: '2026-10-21' })).toThrow();
  });

  test('without the events scope Google refuses with insufficient_scope', async () => {
    const { fetch } = fakeFetch(
      json({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, 403),
    );
    await expect(
      write.run(
        context(fetch),
        write.input.parse({ from: '2026-10-20T12:00:00Z', to: '2026-10-20T13:00:00Z' }),
      ),
    ).rejects.toMatchObject({ reason: 'insufficient_scope' });
  });

  test('is a write over an event range', () => {
    expect(write.effect).toBe('write');
    expect(write.toolName).toBe('write_calendar');
    expect(write.approval.rule).toEqual({ match: 'event_window', from: 'from', to: 'to' });
  });
});

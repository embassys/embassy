import { ConnectorError, parseSearch, type Capability } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import {
  kql,
  MAILBOX_CONCURRENCY,
  microsoft,
  microsoftError,
  microsoftSettings,
  pageQuery,
  pageToken,
  type MicrosoftSettings,
} from '../src/index.ts';
import { eventZone } from '../src/calendar.ts';
import { WINDOWS_ZONES } from '../src/windows-zones.ts';
import { graphEvents, graphMessages } from './fixtures.ts';

const settings: MicrosoftSettings = {
  clientId: '00000000-0000-0000-0000-000000000001',
  clientSecret: 'secret 1',
};

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: string | undefined;
}

/** A fake Graph that records each call and answers with `answer`. */
function graph(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const call = {
      url: new URL(input instanceof Request ? input.url : input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const path = (call: Call) => call.url.pathname.replace(/^\/v1\.0/, '');

function capability(id: string): Capability<MicrosoftSettings> {
  const found = microsoft.capabilities.find((c) => c.id === id);
  if (!found) throw new Error(id);
  return found as Capability<MicrosoftSettings>;
}

function run(id: string, input: unknown, fetch: ReturnType<typeof graph>['fetch'], bindings = {}) {
  const context = testContext({
    settings,
    fetch,
    connector: microsoft,
    bindings,
    now: new Date('2026-10-23T12:00:00Z'),
  });
  const one = capability(id);
  return one.run(context, one.input.parse(input));
}

describe('settings', () => {
  test('take the client ID as a GUID and a tenant as a word, directory ID or domain', () => {
    expect(microsoftSettings.safeParse(settings).success).toBe(true);
    expect(microsoftSettings.safeParse({ ...settings, clientId: 'abc' }).success).toBe(false);
    for (const tenant of ['common', 'consumers', 'contoso.onmicrosoft.com', settings.clientId])
      expect(microsoftSettings.safeParse({ ...settings, tenant }).success).toBe(true);
    expect(microsoftSettings.safeParse({ ...settings, tenant: 'a/b' }).success).toBe(false);
  });
});

describe('connecting', () => {
  const authorize = (tenant?: string) =>
    new URL(
      microsoft.auth.authorizeUrl({
        settings: { ...settings, ...(tenant ? { tenant } : {}) },
        redirectUri: 'https://t.example/v1/connections/microsoft/callback',
        state: 's',
        codeChallenge: 'c',
        kinds: ['calendar', 'email'],
      }),
    );

  test('asks every account type by default, with the picker and a refresh token', () => {
    const url = authorize();
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(url.searchParams.get('scope')).toBe(
      'openid email offline_access User.Read Calendars.ReadWrite Mail.Read Mail.Send',
    );
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  test('one organization signs in and trades codes at its own endpoints', async () => {
    expect(authorize('contoso.com').pathname).toBe('/contoso.com/oauth2/v2.0/authorize');
    const { fetch, calls } = graph(() => jsonResponse({ access_token: 'a1', refresh_token: 'r1' }));
    await microsoft.auth.exchange(
      {
        settings: { ...settings, tenant: 'contoso.com' },
        redirectUri: 'https://t.example/cb',
        code: 'k',
        codeVerifier: 'v',
      },
      fetch,
    );
    expect(calls[0]!.url.href).toBe(
      'https://login.microsoftonline.com/contoso.com/oauth2/v2.0/token',
    );
  });

  test('a refresh asks for what the account already allowed, and keeps the new refresh token', async () => {
    const { fetch, calls } = graph(() =>
      jsonResponse({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }),
    );
    const tokens = await microsoft.auth.refresh({ settings, refreshToken: 'r1' }, fetch);
    expect(tokens).toMatchObject({ accessToken: 'a2', refreshToken: 'r2' });
    expect(new URLSearchParams(calls[0]!.body).get('scope')).toBe(
      'https://graph.microsoft.com/.default offline_access',
    );
  });

  test('names the account by its Graph ID, labelled with its address', async () => {
    const { fetch, calls } = graph(() =>
      jsonResponse({ id: 'a1b2c3', mail: null, userPrincipalName: 'ann@contoso.com' }),
    );
    expect(await microsoft.auth.identify({ accessToken: 't' }, fetch)).toEqual({
      subject: 'a1b2c3',
      label: 'ann@contoso.com',
    });
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer t');
  });

  test('refuses a connection without calendar reading, in either spelling of a scope', () => {
    const check = (scopes: string[], kinds: string[]) => microsoft.auth.checkScopes!(scopes, kinds);
    expect(check(['https://graph.microsoft.com/Calendars.ReadWrite'], ['calendar'])).toBeNull();
    expect(check(['Calendars.Read', 'Mail.Read'], ['calendar', 'email'])).toBeNull();
    expect(check(['Mail.Read'], ['calendar', 'email'])).toMatch(/Outlook calendar/);
    expect(check(['Mail.Read'], ['email'])).toBeNull();
  });

  test('has no revocation: Microsoft revokes no single app token', () => {
    expect('revoke' in microsoft.auth).toBe(false);
  });
});

describe('errors', () => {
  const read = (status: number, json: unknown, headers: Record<string, string> = {}) =>
    microsoftError(new Response(null, { status, headers }), { text: JSON.stringify(json), json });

  test('a wrong or expired secret is the admin’s to fix, even as invalid_grant', () => {
    expect(read(401, { error: 'invalid_client', error_codes: [7000215] })?.reason).toBe(
      'provider_configuration_error',
    );
    expect(read(400, { error: 'invalid_grant', error_codes: [7000222] })?.reason).toBe(
      'provider_configuration_error',
    );
  });

  test('an expired sign-in or token reconnects', () => {
    expect(read(400, { error: 'invalid_grant', error_codes: [70008] })?.reason).toBe(
      'reconnect_required',
    );
    expect(read(401, { error: { code: 'InvalidAuthenticationToken' } })?.reason).toBe(
      'reconnect_required',
    );
  });

  test('throttling waits as Graph says, on 429 and on 503 with Retry-After', () => {
    expect(read(429, {}, { 'retry-after': '7' })).toMatchObject({
      reason: 'rate_limited',
      retryAfter: 7,
    });
    expect(read(503, {}, { 'retry-after': '3' })?.reason).toBe('rate_limited');
    expect(read(503, {})?.reason).toBe('temporarily_unavailable');
  });

  test('a refused permission and a missing mailbox read as such', () => {
    expect(read(403, { error: { code: 'ErrorAccessDenied' } })?.reason).toBe('insufficient_scope');
    const none = read(404, { error: { code: 'MailboxNotEnabledForRESTAPI' } });
    expect(none).toBeInstanceOf(ConnectorError);
    expect(none?.reason).toBe('microsoft.mailbox_unavailable');
  });
});

describe('pages', () => {
  test('a next link becomes a cursor that only goes back to Graph as its own parameter', () => {
    expect(pageToken('https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc')).toBe('t:abc');
    expect(pageToken('https://graph.microsoft.com/v1.0/me/calendar/calendarView?$skip=25')).toBe(
      's:25',
    );
    expect(pageToken(undefined)).toBeNull();
    expect(pageQuery('t:abc')).toEqual({ $skiptoken: 'abc' });
    expect(pageQuery('s:25')).toEqual({ $skip: '25' });
    for (const bad of ['s:x', 'abc', 't:'])
      expect(() => pageQuery(bad)).toThrowError(
        expect.objectContaining({ reason: 'invalid_input' }),
      );
  });
});

describe('mail', () => {
  test('a search becomes KQL with every value quoted', () => {
    expect(kql(parseSearch('from:ann@example.com AND "the plan" NOT subject:draft'))).toBe(
      '(from:"ann@example.com" AND "the plan" AND NOT (subject:"draft"))',
    );
    expect(kql(parseSearch('date:[2026-01-01 TO 2026-02-01}'))).toBe(
      '(received>=2026-01-01 AND received<2026-02-01)',
    );
    // A quote or backslash in a value cannot close the quotes around it.
    expect(kql({ type: 'term', field: 'subject', value: 'a "b\\', phrase: true })).toBe(
      'subject:"a  b"',
    );
  });

  function mailbox(messages = graphMessages) {
    return graph((call) => {
      const p = path(call);
      if (p === '/me/messages')
        return jsonResponse({
          value: messages.map((m) => ({ ...m, body: undefined })),
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=n2',
        });
      if (p.startsWith('/me/mailFolders/'))
        return jsonResponse({ id: `folder-${p.split('/')[3]}` });
      const found = messages.find((m) => p === `/me/messages/${m.id}`);
      if (found) return jsonResponse(found);
      if (p === '/me/messages/m1/attachments')
        return jsonResponse({
          value: [
            { id: 'a1', name: 'plan.pdf', contentType: 'application/pdf', size: 3 },
            { id: 'a2', name: 'Fwd', '@odata.type': '#microsoft.graph.itemAttachment' },
          ],
        });
      return jsonResponse({ error: { code: 'ErrorItemNotFound' } }, 404);
    });
  }

  test('lists by KQL, reads bodies as text for the first messages only, and pages', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...graphMessages[0]!, id: `m${i}` }));
    const { fetch, calls } = mailbox(many);
    const result = (await run('email.search', { query_search: 'project' }, fetch)) as {
      messages: { id: string; body_text: string | null; from: string | null }[];
      next_cursor: string | null;
    };
    const search = calls.find((c) => path(c) === '/me/messages')!;
    expect(search.url.searchParams.get('$search')).toBe('"\\"project\\""');
    expect(search.url.searchParams.get('$select')).not.toContain('body,');
    expect(result.messages.map((m) => m.body_text !== null)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(result.messages[0]!.from).toBe('ann@example.com');
    expect(result.next_cursor).toBe('t:n2');
    // Messages listed without a body are read from the listing, never asked for again.
    const reads = calls.filter((c) => /^\/me\/messages\/m\d$/.test(path(c)));
    expect(reads.map(path)).toEqual([
      '/me/messages/m0',
      '/me/messages/m1',
      '/me/messages/m2',
      '/me/messages/m3',
      '/me/messages/m4',
    ]);
    expect(reads.every((c) => c.headers.get('prefer') === 'outlook.body-content-type="text"')).toBe(
      true,
    );
  });

  test('leaves out deleted and junk mail', async () => {
    const junk = { ...graphMessages[1]!, parentFolderId: 'folder-junkemail' };
    const { fetch } = mailbox([graphMessages[0]!, junk]);
    const result = (await run('email.search', { query_search: 'project' }, fetch)) as {
      messages: { id: string }[];
    };
    expect(result.messages.map((m) => m.id)).toEqual(['m1']);
  });

  test('lists file attachments only, in Graph’s order', async () => {
    const withFile = { ...graphMessages[0]!, hasAttachments: true };
    const { fetch } = mailbox([withFile]);
    const result = (await run('email.search', { query_search: 'project' }, fetch)) as {
      messages: { attachments: unknown[] }[];
    };
    expect(result.messages[0]!.attachments).toEqual([
      { filename: 'plan.pdf', media_type: 'application/pdf', size_bytes: 3 },
    ]);
  });

  test('downloads an attachment smaller than Graph lists it, as Graph counts its properties too', async () => {
    const withFile = { ...graphMessages[0]!, hasAttachments: true };
    const { fetch } = graph((call) => {
      const p = path(call);
      if (p.startsWith('/me/mailFolders/')) return jsonResponse({ id: 'folder-x' });
      if (p === '/me/messages/m1') return jsonResponse(withFile);
      if (p === '/me/messages/m1/attachments')
        return jsonResponse({
          value: [{ id: 'a1', name: 'check.txt', contentType: 'text/plain', size: 303 }],
        });
      if (p === '/me/messages/m1/attachments/a1')
        return jsonResponse({ contentBytes: btoa('Attachment check') });
      return jsonResponse({}, 404);
    });
    const read = capability('email.search');
    const context = testContext({ settings, fetch, connector: microsoft });
    const input = read.input.parse({ query_search: 'project' });
    const { file } = await read.keep!.files!.read(context, input, 'm1', 0);
    expect(file).toMatchObject({ filename: 'check.txt', size: 303 });
    expect(new TextDecoder().decode(await file!.content())).toBe('Attachment check');
  });

  test('never has more than four calls in flight in one mailbox', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...graphMessages[0]!,
      id: `m${i}`,
      hasAttachments: true,
    }));
    let inFlight = 0;
    let most = 0;
    const { fetch } = graph(async (call) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const p = path(call);
      if (p === '/me/messages') return jsonResponse({ value: many });
      if (p.startsWith('/me/mailFolders/')) return jsonResponse({ id: 'folder-x' });
      if (p.endsWith('/attachments')) return jsonResponse({ value: [] });
      return jsonResponse(many.find((m) => p === `/me/messages/${m.id}`));
    });
    await run('email.search', { query_search: 'project' }, fetch);
    expect(most).toBe(MAILBOX_CONCURRENCY);
  });

  test('sends with sendMail, saved to Sent Items, and names the message by a header of ours', async () => {
    const { fetch, calls } = graph(() => new Response(null, { status: 202 }));
    const sent = (await run(
      'email.send',
      { to: 'ann@example.com', subject: 'Hello', body: 'Hi Ann' },
      fetch,
    )) as { message_id: string; status: string };
    expect(path(calls[0]!)).toBe('/me/sendMail');
    const body = JSON.parse(calls[0]!.body!);
    expect(body).toEqual({
      message: {
        subject: 'Hello',
        body: { contentType: 'Text', content: 'Hi Ann' },
        toRecipients: [{ emailAddress: { address: 'ann@example.com' } }],
        internetMessageHeaders: [{ name: 'X-Embassy-Message-Id', value: sent.message_id }],
      },
      saveToSentItems: true,
    });
    expect(sent.status).toBe('sent');
  });

  test('sends Graph fileAttachment objects when staged uploads are attached', async () => {
    const { fetch, calls } = graph(() => new Response(null, { status: 202 }));
    const uploadId = '0195f200-0000-7000-8000-000000000002';
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const one = capability('email.send');
    const sent = (await one.run(
      testContext({
        settings,
        fetch,
        connector: microsoft,
        now: new Date('2026-10-23T12:00:00Z'),
        uploads: [
          {
            id: uploadId,
            filename: 'doc.pdf',
            mediaType: 'application/pdf',
            sizeBytes: bytes.byteLength,
            sha256: 'def',
            content: async () => bytes,
          },
        ],
      }),
      one.input.parse({
        to: 'ann@example.com',
        subject: 'File',
        body: 'See attached.',
        attachment_ids: [uploadId],
      }),
    )) as { message_id: string; status: string; attachments?: unknown[] };
    expect(sent.status).toBe('sent');
    expect(sent.attachments).toEqual([
      { filename: 'doc.pdf', media_type: 'application/pdf', size_bytes: 4 },
    ]);
    const body = JSON.parse(calls[0]!.body!);
    expect(body.message.attachments).toEqual([
      {
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'doc.pdf',
        contentType: 'application/pdf',
        contentBytes: btoa('%PDF'),
      },
    ]);
  });
});

describe('calendar', () => {
  test('names an event’s zone the IANA way, mapping Outlook’s Windows names', () => {
    expect(eventZone('Europe/London')).toBe('Europe/London');
    expect(eventZone('GMT Standard Time')).toBe('Europe/London');
    expect(eventZone('W. Europe Standard Time')).toBe('Europe/Berlin');
    expect(eventZone('Pacific Standard Time')).toBe('America/Los_Angeles');
    expect(eventZone('Nowhere Standard Time')).toBe('UTC');
    expect(eventZone(null)).toBe('UTC');
  });

  test('every Windows name in the table maps to a zone this runtime knows', () => {
    const unknown = Object.entries(WINDOWS_ZONES).filter(
      ([windows, iana]) => eventZone(windows) !== iana && eventZone(windows) !== windows,
    );
    expect(unknown).toEqual([]);
  });

  test('reads the chosen range in UTC, as plain text, and pages', async () => {
    // Graph will not list the calendars: the default one is read, unnamed.
    const { fetch, calls } = graph((call) =>
      path(call) === '/me/calendars'
        ? jsonResponse({ error: { code: 'ErrorAccessDenied' } }, 403)
        : jsonResponse({
            value: graphEvents,
            '@odata.nextLink':
              'https://graph.microsoft.com/v1.0/me/calendar/calendarView?$skip=25&startDateTime=x',
          }),
    );
    const result = (await run('calendar.events', { show_titles: true }, fetch)) as {
      events: unknown[];
      next_cursor: string | null;
    };
    const call = calls[1]!;
    expect(path(call)).toBe('/me/calendar/calendarView');
    expect(call.url.searchParams.get('startDateTime')).toBe('2026-10-23T12:00:00.000Z');
    expect(call.headers.get('prefer')).toBe(
      'outlook.timezone="UTC", outlook.body-content-type="text"',
    );
    expect(result.events).toEqual([
      {
        id: 'e1',
        title: 'Standup',
        time: {
          kind: 'timed',
          start: '2026-10-24T09:00:00.000Z',
          end: '2026-10-24T09:15:00.000Z',
          timezone: 'Europe/London',
        },
        status: 'confirmed',
        description: 'Daily.',
        location: 'Room 1',
        attendees: ['a@example.com', 'b@example.com'],
        meeting_url: 'https://teams.microsoft.com/l/meetup-join/1',
      },
      {
        id: 'e2',
        title: 'Offsite',
        time: {
          kind: 'all_day',
          start_date: '2026-10-26',
          end_date: '2026-10-27',
          timezone: 'America/Los_Angeles',
        },
        status: 'tentative',
        description: null,
        location: null,
        attendees: [],
        meeting_url: null,
      },
    ]);
    expect(result.next_cursor).toBe('s:25');
  });

  test('busy times ask Graph for no titles or details', async () => {
    const { fetch, calls } = graph((call) =>
      path(call) === '/me/calendars'
        ? jsonResponse({ value: [{ id: 'AAMk0', name: 'Calendar', isDefaultCalendar: true }] })
        : jsonResponse({ value: graphEvents }),
    );
    const result = (await run('calendar.events', { show_titles: false }, fetch)) as {
      events: Record<string, unknown>[];
    };
    const select = calls
      .find((c) => path(c).endsWith('/calendarView'))!
      .url.searchParams.get('$select')!;
    expect(select).not.toMatch(/subject|body|location|attendees|onlineMeeting/);
    expect(Object.keys(result.events[0]!).sort()).toEqual(['id', 'status', 'time']);
  });

  test('reads every calendar, in order of start, each event naming its calendar and colour (D242)', async () => {
    const at = (id: string, hour: number) => ({
      ...graphEvents[0]!,
      id,
      start: { dateTime: `2026-10-24T0${hour}:00:00.0000000`, timeZone: 'UTC' },
      end: { dateTime: `2026-10-24T0${hour}:30:00.0000000`, timeZone: 'UTC' },
    });
    const { fetch, calls } = graph((call) => {
      if (path(call) === '/me/calendars')
        return jsonResponse({
          value: [
            { id: 'AAMk1', name: 'Family', hexColor: '#E74856', isDefaultCalendar: false },
            { id: 'AAMk0', name: 'Calendar', hexColor: '', isDefaultCalendar: true },
            { id: '..', name: 'Not a calendar' },
          ],
        });
      if (path(call) === '/me/calendars/AAMk1/calendarView')
        return jsonResponse({ value: [at('f1', 2), at('f2', 5)] });
      if (path(call) === '/me/events/f1') return jsonResponse(at('f1', 2));
      return jsonResponse({ value: [at('d1', 1), at('d2', 3)] });
    });
    const result = (await run('calendar.events', { show_titles: true }, fetch)) as {
      events: Record<string, unknown>[];
    };
    expect(result.events.map((e) => e.id)).toEqual(['d1', 'f1@AAMk1', 'd2', 'f2@AAMk1']);
    expect(result.events[0]!.calendar).toEqual({ id: 'AAMk0', name: 'Calendar', color: null });
    expect(result.events[1]!.calendar).toEqual({ id: 'AAMk1', name: 'Family', color: '#e74856' });
    expect(
      calls
        .map(path)
        .filter((p) => p.endsWith('/calendarView'))
        .sort(),
    ).toEqual(['/me/calendar/calendarView', '/me/calendars/AAMk1/calendarView']);
    const list = calls.find((c) => path(c) === '/me/calendars')!;
    expect(list.url.searchParams.get('$select')).toBe('id,name,hexColor,isDefaultCalendar');
    // Listed once per read, however many events and calendars.
    expect(calls.filter((c) => path(c) === '/me/calendars')).toHaveLength(1);
    // A follow reads the event by its own ID and names the calendar its listed ID gives.
    const again = (await capability('calendar.events').keep!.recall(
      testContext({ settings, fetch, connector: microsoft, now: new Date('2026-10-23T12:00:00Z') }),
      { show_titles: true },
      { ids: ['f1@AAMk1'], full: [] },
    )) as { events: Record<string, unknown>[] };
    expect(again.events).toEqual([result.events[1]]);
  });

  test('an approval no longer chooses the calendar a read covers; an added event still goes on the chosen one', async () => {
    expect(capability('calendar.events').bindings ?? []).toEqual([]);
    const { fetch } = graph(() => jsonResponse({ value: [] }));
    await expect(
      run('calendar.write', { from: '2026-10-24T08:00:00Z', to: '2026-10-24T09:00:00Z' }, fetch, {
        calendars: ['..'],
      }),
    ).rejects.toMatchObject({ reason: 'calendar_invalid' });
  });

  test("the default calendar's automatic colour is none, and busy times name no calendar", async () => {
    const { fetch, calls } = graph((call) =>
      path(call) === '/me/calendars'
        ? jsonResponse({
            value: [{ id: 'AAMk0', name: 'Calendar', hexColor: '', isDefaultCalendar: true }],
          })
        : jsonResponse({ value: graphEvents }),
    );
    const read = (await run('calendar.events', { show_titles: true }, fetch)) as {
      events: Record<string, unknown>[];
    };
    expect(read.events[0]!.calendar).toEqual({ id: 'AAMk0', name: 'Calendar', color: null });
    calls.length = 0;
    const busy = (await run('calendar.events', { show_titles: false }, fetch)) as {
      events: Record<string, unknown>[];
    };
    expect(busy.events[0]).not.toHaveProperty('calendar');
    expect(calls.map(path)).toEqual(['/me/calendars', '/me/calendar/calendarView']);
  });

  test('adds an event in UTC and gives it back in the zone asked for', async () => {
    const { fetch, calls } = graph(() =>
      jsonResponse({
        ...graphEvents[0],
        id: 'new-1',
        subject: 'Dentist',
        start: { dateTime: '2026-10-24T08:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-10-24T09:00:00.0000000', timeZone: 'UTC' },
      }),
    );
    const result = (await run(
      'calendar.write',
      {
        from: '2026-10-24T09:00:00+01:00',
        to: '2026-10-24T10:00:00+01:00',
        title: 'Dentist',
        timezone: 'Europe/London',
      },
      fetch,
    )) as { event_id: string; event: { time: { timezone: string } } };
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      subject: 'Dentist',
      start: { dateTime: '2026-10-24T08:00:00', timeZone: 'UTC' },
      end: { dateTime: '2026-10-24T09:00:00', timeZone: 'UTC' },
    });
    expect(result.event_id).toBe('new-1');
    expect(result.event.time.timezone).toBe('Europe/London');
  });
});

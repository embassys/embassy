/** Runs the real Microsoft connector against the HTTP mock Microsoft server. */
import { microsoft, type MicrosoftSettings } from '@embassys/connector-microsoft';
import { codeChallenge, ConnectorError, type Capability } from '@embassys/connector-sdk';
import { connectorContract, testContext } from '@embassys/connector-sdk/testing';
import { json, type RunningMockServer } from '@embassys/mock-provider';
import { people } from '@embassys/people';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { startMockMicrosoft, type MicrosoftMockProvider } from '../src/index.ts';

let server: RunningMockServer<MicrosoftMockProvider>;
const settings: MicrosoftSettings = {
  clientId: '11111111-2222-3333-4444-555555555555',
  clientSecret: 'mock-microsoft-secret',
};

beforeAll(async () => {
  server = await startMockMicrosoft();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.reset();
});

/** Rewrites connectorContract's default `test-token` to the seeded account's bearer token. */
const contractFetch: typeof fetch = (input, init) => {
  const req = input instanceof Request ? new Request(input, init) : new Request(input, init);
  if (req.headers.get('authorization') === 'Bearer test-token') {
    const headers = new Headers(req.headers);
    headers.set('authorization', 'Bearer ms-access-kai');
    return server.fetch(new Request(req, { headers }));
  }
  return server.fetch(req);
};

connectorContract(microsoft, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  account: { subject: 'ms-user-kai-0001', label: people.kai.email },
  capabilities: {
    'calendar.events': [
      { name: 'calendar.events with titles', input: { show_titles: true }, fetch: contractFetch },
      { name: 'calendar.events, busy times', input: { show_titles: false }, fetch: contractFetch },
    ],
    'calendar.write': {
      input: {
        from: '2026-10-24T15:00:00Z',
        to: '2026-10-24T15:30:00Z',
        title: 'Dentist',
        timezone: 'UTC',
      },
      fetch: contractFetch,
    },
    'calendar.update': [
      {
        name: 'calendar.update edit',
        input: { event_id: 'ms-ev-1', title: 'Updated Standup', location: 'Room 3C' },
        fetch: contractFetch,
      },
      {
        name: 'calendar.update delete',
        input: { event_id: 'ms-ev-2', delete: true },
        fetch: contractFetch,
      },
    ],
    'email.search': {
      input: { query_search: 'project' },
      fetch: contractFetch,
    },
    'email.send': {
      input: { to: people.ann.email, subject: 'Hello', body: 'Hi from Outlook.' },
      fetch: contractFetch,
    },
  },
});

describe('@embassys/mock-microsoft HTTP server', () => {
  function cap(id: string): Capability<MicrosoftSettings> {
    return microsoft.capabilities.find((c) => c.id === id) as Capability<MicrosoftSettings>;
  }

  function ctx(accessToken = 'ms-access-kai') {
    return testContext({
      settings,
      fetch: (input, init) => server.fetch(input, init),
      connector: microsoft,
      account: { subject: 'ms-user-kai-0001', label: people.kai.email },
      accessToken,
      now: new Date('2026-10-23T12:00:00Z'),
    });
  }

  it('completes Entra OAuth2 PKCE authorize, exchange, identify and refresh', async () => {
    const proxyFetch: typeof fetch = (input, init) => server.fetch(input, init);
    const redirectUri = 'https://embassy.example/v1/connections/microsoft/callback';
    const codeVerifier = 'ms-verifier-0123456789abcdef0123456789abcdef0123456789';
    const challenge = await codeChallenge(codeVerifier);
    const authUrl = microsoft.auth.authorizeUrl({
      settings,
      redirectUri,
      state: 'ms-state',
      codeChallenge: challenge,
      kinds: ['calendar', 'email'],
    });
    const consent = await proxyFetch(authUrl, { redirect: 'manual' });
    expect(consent.status).toBe(302);
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;

    const tokens = await microsoft.auth.exchange(
      { settings, code, redirectUri, codeVerifier },
      proxyFetch,
    );
    expect(tokens.refreshToken).toBeTruthy();

    const account = await microsoft.auth.identify({ accessToken: tokens.accessToken }, proxyFetch);
    expect(account).toEqual({ subject: 'ms-user-kai-0001', label: people.kai.email });

    const refreshed = await microsoft.auth.refresh(
      { settings, refreshToken: tokens.refreshToken! },
      proxyFetch,
    );
    expect(refreshed.accessToken).not.toBe(tokens.accessToken);
    expect(refreshed.refreshToken).not.toBe(tokens.refreshToken);
  });

  it('reads attachments, excludes deleted items, and maps Graph errors', async () => {
    const c = ctx();
    const emailCap = cap('email.search');
    const { file } = await emailCap.keep!.files!.read(
      c,
      emailCap.input.parse({ query_search: 'project' }),
      'ms-msg-1',
      0,
    );
    expect(file?.filename).toBe('summary.txt');
    expect(new TextDecoder().decode(await file!.content())).toBe('Outlook attachment text.\n');

    // Deleted-folder message is excluded when recalled.
    const recalled = (await emailCap.keep!.recall(
      c,
      emailCap.input.parse({ query_search: 'trash' }),
      {
        ids: ['ms-msg-deleted'],
        full: [],
      },
    )) as { messages: unknown[] };
    expect(recalled.messages).toEqual([]);

    // Inject MailboxNotEnabledForRESTAPI error.
    server.provider.setFault('GET /v1.0/me/calendar/calendarView', () =>
      json({ error: { code: 'MailboxNotEnabledForRESTAPI', message: 'No mailbox' } }, 404),
    );
    await expect(
      cap('calendar.events').run(ctx(), cap('calendar.events').input.parse({ show_titles: true })),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ConnectorError && e.reason === 'microsoft.mailbox_unavailable',
    );
  });
});

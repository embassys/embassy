/** Runs the real Google connector against the HTTP mock Google server. */
import { google, type GoogleSettings } from '@embassys/connector-google';
import { codeChallenge, ConnectorError, type Capability } from '@embassys/connector-sdk';
import { connectorContract, testContext } from '@embassys/connector-sdk/testing';
import { json, type RunningMockServer } from '@embassys/mock-provider';
import { people } from '@embassys/people';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { startMockGoogle, type GoogleMockProvider } from '../src/index.ts';

let server: RunningMockServer<GoogleMockProvider>;
const settings: GoogleSettings = {
  clientId: 'mock-google.apps.googleusercontent.com',
  clientSecret: 'mock-google-secret',
};

beforeAll(async () => {
  server = await startMockGoogle();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.reset();
});

const proxyFetch: typeof fetch = (input, init) => server.fetch(input, init);

/** Rewrites connectorContract's default `test-token` to the seeded account's bearer token. */
const contractFetch: typeof fetch = (input, init) => {
  const req = input instanceof Request ? new Request(input, init) : new Request(input, init);
  if (req.headers.get('authorization') === 'Bearer test-token') {
    const headers = new Headers(req.headers);
    headers.set('authorization', 'Bearer google-access-kai');
    return server.fetch(new Request(req, { headers }));
  }
  return server.fetch(req);
};

connectorContract(google, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  account: { subject: 'google-sub-kai', label: people.kai.email },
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
        input: { event_id: 'ev-standup', title: 'Updated Standup', location: 'Room 5C' },
        fetch: contractFetch,
      },
      {
        name: 'calendar.update delete',
        input: { event_id: 'ev-offsite', delete: true },
        fetch: contractFetch,
      },
    ],
    'email.search': {
      input: { query_search: 'project' },
      fetch: contractFetch,
    },
    'email.send': {
      input: { to: people.ann.email, subject: 'Hello', body: 'Hi there.' },
      fetch: contractFetch,
    },
    'docs.search': [
      { name: 'docs.search listing', input: { query_search: 'Plan' }, fetch: contractFetch },
      {
        name: 'docs.search opening one',
        input: { query_search: 'Plan', document: 'doc-1' },
        fetch: contractFetch,
      },
    ],
    'docs.write': {
      input: { action: 'create', title: 'Draft', content: '# Draft\n\nBody.' },
      fetch: contractFetch,
    },
  },
});

describe('@embassys/mock-google HTTP server', () => {
  function cap(id: string): Capability<GoogleSettings> {
    return google.capabilities.find((c) => c.id === id) as Capability<GoogleSettings>;
  }

  function ctx(accessToken = 'google-access-kai') {
    return testContext({
      settings,
      fetch: proxyFetch,
      connector: google,
      account: { subject: 'google-sub-kai', label: people.kai.email },
      accessToken,
      now: new Date('2026-10-23T12:00:00Z'),
    });
  }

  it('completes OAuth2 PKCE authorize, exchange, identify, refresh and revoke', async () => {
    const redirectUri = 'https://embassy.example/v1/connections/google/callback';
    const codeVerifier = 'verifier-0123456789abcdef0123456789abcdef0123456789';
    const challenge = await codeChallenge(codeVerifier);
    const authUrl = google.auth.authorizeUrl({
      settings,
      redirectUri,
      state: 'state-123',
      codeChallenge: challenge,
      kinds: ['calendar', 'email', 'document'],
    });
    const consent = await proxyFetch(authUrl, { redirect: 'manual' });
    expect(consent.status).toBe(302);
    const location = new URL(consent.headers.get('location')!);
    expect(location.searchParams.get('state')).toBe('state-123');
    const code = location.searchParams.get('code')!;

    const tokens = await google.auth.exchange(
      { settings, code, redirectUri, codeVerifier },
      proxyFetch,
    );
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.scopes.length).toBeGreaterThan(2);

    const account = await google.auth.identify({ accessToken: tokens.accessToken }, proxyFetch);
    expect(account).toEqual({ subject: 'google-sub-kai', label: people.kai.email });

    const refreshed = await google.auth.refresh(
      { settings, refreshToken: tokens.refreshToken! },
      proxyFetch,
    );
    expect(refreshed.accessToken).not.toBe(tokens.accessToken);

    await google.auth.revoke!({ token: refreshed.accessToken }, proxyFetch);
    await expect(
      google.auth.identify({ accessToken: refreshed.accessToken }, proxyFetch),
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
  });

  it('persists writes across calendar, gmail and docs and reads attachments', async () => {
    const c = ctx();
    const written = (await cap('calendar.write').run(
      c,
      cap('calendar.write').input.parse({
        from: '2026-10-28T10:00:00Z',
        to: '2026-10-28T11:00:00Z',
        title: 'Launch sync',
        timezone: 'UTC',
      }),
    )) as { event_id: string };
    const listed = (await cap('calendar.events').run(
      c,
      cap('calendar.events').input.parse({
        from: '2026-10-28T00:00:00Z',
        to: '2026-10-29T00:00:00Z',
        show_titles: true,
      }),
    )) as { events: { id: string; title: string }[] };
    expect(listed.events.some((e) => e.id === written.event_id && e.title === 'Launch sync')).toBe(
      true,
    );

    const created = (await cap('docs.write').run(
      c,
      cap('docs.write').input.parse({
        action: 'create',
        title: 'Runbook',
        content: '# Runbook\n\nStep one.',
      }),
    )) as { document_id: string };
    await cap('docs.write').run(
      c,
      cap('docs.write').input.parse({
        action: 'append',
        document: created.document_id,
        content: 'Step two.',
      }),
    );
    const opened = (await cap('docs.search').run(
      c,
      cap('docs.search').input.parse({ query_search: 'Runbook', document: created.document_id }),
    )) as { documents: { body_text: string }[] };
    expect(opened.documents[0]?.body_text).toContain('Step one.');
    expect(opened.documents[0]?.body_text).toContain('Step two.');

    const emailCap = cap('email.search');
    const { file } = await emailCap.keep!.files!.read(
      c,
      emailCap.input.parse({ query_search: 'project' }),
      'msg-1',
      0,
    );
    expect(file?.filename).toBe('notes.txt');
    const bytes = await file!.content();
    expect(new TextDecoder().decode(bytes)).toBe('Kickoff attachment body.\n');
  });

  it('maps injected Google errors accurately', async () => {
    server.provider.setFault('GET /calendar/v3/calendars/:calendarId/events', () =>
      json(
        {
          error: {
            code: 403,
            message: 'Calendar API disabled',
            errors: [{ reason: 'accessNotConfigured' }],
            status: 'PERMISSION_DENIED',
          },
        },
        403,
      ),
    );
    await expect(
      cap('calendar.events').run(ctx(), cap('calendar.events').input.parse({ show_titles: true })),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ConnectorError && e.reason === 'provider_configuration_error',
    );
  });
});

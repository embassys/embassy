/**
 * Live-vs-mock wire parity verifiers for every external-provider connector.
 *
 * Every time a live test runs (`pnpm live`, `microsoft-check`, `todoist-check`,
 * or `verify-mocks`), these verifiers run the real connector against both the
 * live provider and a fresh local instance of its mock server, comparing HTTP
 * statuses, content types and PII-free JSON wire shapes endpoint by endpoint.
 * Any drift fails the run.
 */
import { google, type GoogleSettings } from '@embassys/connector-google';
import { microsoft, type MicrosoftSettings } from '@embassys/connector-microsoft';
import type { Capability } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { todoist, type TodoistSettings } from '@embassys/connector-todoist';
import { classifyEchoEndpoint, startMockEcho } from '@embassys/mock-echo';
import { classifyGoogleEndpoint, startMockGoogle } from '@embassys/mock-google';
import { classifyMicrosoftEndpoint, startMockMicrosoft } from '@embassys/mock-microsoft';
import {
  compareWireParity,
  recordWireFetch,
  type FetchLike,
  type ParityReport,
} from '@embassys/mock-provider';
import { classifyTodoistEndpoint, startMockTodoist } from '@embassys/mock-todoist';

function capabilityOf<S>(
  capabilities: readonly Capability<S, any, any>[],
  id: string,
): Capability<S> {
  const found = capabilities.find((c) => c.id === id);
  if (!found) throw new Error(`Capability "${id}" not found`);
  return found as Capability<S>;
}

const GOOGLE_OPTIONAL_PATHS: Record<string, readonly string[]> = {
  'GET /v1/userinfo': ['email_verified', 'name', 'given_name', 'family_name', 'picture'],
  'GET /calendar/v3/users/me/calendarList': [
    'nextPageToken',
    'items[].summaryOverride',
    'items[].backgroundColor',
    'items[].primary',
  ],
  'GET /calendar/v3/calendars/:calendarId/events': [
    'nextPageToken',
    'summary',
    'items[].description',
    'items[].location',
    'items[].attendees',
    'items[].hangoutLink',
    'items[].start.date',
    'items[].start.dateTime',
    'items[].start.timeZone',
    'items[].end.date',
    'items[].end.dateTime',
    'items[].end.timeZone',
  ],
  'GET /calendar/v3/calendars/:calendarId/events/:eventId': [
    'description',
    'location',
    'attendees',
    'hangoutLink',
    'start.date',
    'start.dateTime',
    'start.timeZone',
    'end.date',
    'end.dateTime',
    'end.timeZone',
  ],
  'GET /gmail/v1/users/me/messages': ['nextPageToken', 'resultSizeEstimate'],
  'GET /gmail/v1/users/me/messages/:id': ['payload.parts', 'payload.body', 'payload.mimeType'],
  'GET /drive/v3/files': ['nextPageToken', 'files[].trashed', 'files[].webViewLink'],
  'GET /drive/v3/files/:id': ['trashed', 'webViewLink'],
};

const MICROSOFT_OPTIONAL_PATHS: Record<string, readonly string[]> = {
  'GET /v1.0/me': ['mail', 'userPrincipalName'],
  'GET /v1.0/me/calendars': ['@odata.nextLink', 'value[].hexColor', 'value[].canEdit'],
  'GET /v1.0/me/calendar/calendarView': [
    '@odata.nextLink',
    'value[].subject',
    'value[].body',
    'value[].location',
    'value[].attendees',
    'value[].onlineMeeting',
  ],
  'GET /v1.0/me/calendars/:id/calendarView': [
    '@odata.nextLink',
    'value[].subject',
    'value[].body',
    'value[].location',
    'value[].attendees',
    'value[].onlineMeeting',
  ],
  'GET /v1.0/me/messages': ['@odata.nextLink', 'value[].ccRecipients', 'value[].parentFolderId'],
  'GET /v1.0/me/messages/:id': ['body', 'ccRecipients', 'parentFolderId'],
};

const TODOIST_OPTIONAL_PATHS: Record<string, readonly string[]> = {
  'GET /api/v1/user': ['email', 'full_name'],
  'GET /api/v1/projects': ['next_cursor'],
  'GET /api/v1/tasks': ['next_cursor', 'results[].due', 'results[].description'],
  'GET /api/v1/tasks/filter': ['next_cursor', 'results[].due', 'results[].description'],
  'GET /api/v1/tasks/:id': ['due', 'description'],
  'POST /api/v1/tasks': ['due', 'description'],
};

export interface GoogleParityOptions {
  settings: GoogleSettings;
  accessToken: string;
  liveFetch?: FetchLike;
  /** Clock anchor for the mock run (defaults to the seed window `2026-10-23T12:00:00Z`). */
  mockNow?: Date;
}

/** Verifies `@embassys/mock-google` against a live Google account using the real connector. */
export async function verifyGoogleMockParity(options: GoogleParityOptions): Promise<ParityReport> {
  const liveFetch = options.liveFetch ?? ((input, init) => fetch(input, init));
  const mockServer = await startMockGoogle();
  try {
    const liveRec = recordWireFetch(liveFetch, classifyGoogleEndpoint);
    const mockRec = recordWireFetch(mockServer.fetch, classifyGoogleEndpoint);

    const runChecks = async (
      runFetch: FetchLike,
      settings: GoogleSettings,
      accessToken: string,
      now: Date,
    ) => {
      const account = await google.auth.identify({ accessToken }, runFetch);
      const context = testContext({
        settings,
        fetch: runFetch,
        connector: google,
        account,
        accessToken,
        now,
      });
      const calCap = capabilityOf(google.capabilities, 'calendar.events');
      const mailCap = capabilityOf(google.capabilities, 'email.search');
      const docCap = capabilityOf(google.capabilities, 'docs.search');

      await calCap.run(context, calCap.input.parse({ show_titles: true, page_size: 5 }));
      await calCap.run(context, calCap.input.parse({ show_titles: false, page_size: 5 }));
      // Exercise 404 gone handling on calendar event recall.
      await calCap.keep!.recall(context, calCap.input.parse({ show_titles: true }), {
        ids: ['nonexistent-embassy-parity-id'],
        full: [],
      });
      await mailCap.run(
        context,
        mailCap.input.parse({ query_search: 'date:[2020-01-01 TO *]', page_size: 5 }),
      );
      await docCap.run(context, docCap.input.parse({ query_search: 'Plan', page_size: 5 }));
    };

    const mockSettings: GoogleSettings = {
      clientId: mockServer.provider.clientId,
      clientSecret: mockServer.provider.clientSecret,
    };
    await runChecks(liveRec.fetch, options.settings, options.accessToken, new Date());
    await runChecks(
      mockRec.fetch,
      mockSettings,
      'google-access-kai',
      options.mockNow ?? new Date('2026-10-23T12:00:00Z'),
    );

    return compareWireParity({
      provider: 'google',
      live: liveRec.exchanges,
      mock: mockRec.exchanges,
      optionalPaths: GOOGLE_OPTIONAL_PATHS,
    });
  } finally {
    await mockServer.close();
  }
}

export interface MicrosoftParityOptions {
  settings: MicrosoftSettings;
  accessToken: string;
  liveFetch?: FetchLike;
  mockNow?: Date;
}

/** Verifies `@embassys/mock-microsoft` against a live Microsoft account using the real connector. */
export async function verifyMicrosoftMockParity(
  options: MicrosoftParityOptions,
): Promise<ParityReport> {
  const liveFetch = options.liveFetch ?? ((input, init) => fetch(input, init));
  const mockServer = await startMockMicrosoft();
  try {
    const liveRec = recordWireFetch(liveFetch, classifyMicrosoftEndpoint);
    const mockRec = recordWireFetch(mockServer.fetch, classifyMicrosoftEndpoint);

    const runChecks = async (
      runFetch: FetchLike,
      settings: MicrosoftSettings,
      accessToken: string,
      now: Date,
    ) => {
      const account = await microsoft.auth.identify({ accessToken }, runFetch);
      const context = testContext({
        settings,
        fetch: runFetch,
        connector: microsoft,
        account,
        accessToken,
        now,
      });
      const calCap = capabilityOf(microsoft.capabilities, 'calendar.events');
      const mailCap = capabilityOf(microsoft.capabilities, 'email.search');

      await calCap.run(context, calCap.input.parse({ show_titles: true, page_size: 5 }));
      await calCap.run(context, calCap.input.parse({ show_titles: false, page_size: 5 }));
      const after = new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
      await mailCap.run(
        context,
        mailCap.input.parse({ query_search: `date:[${after} TO *]`, page_size: 5 }),
      );
    };

    const mockSettings: MicrosoftSettings = {
      clientId: mockServer.provider.clientId,
      clientSecret: mockServer.provider.clientSecret,
    };
    await runChecks(liveRec.fetch, options.settings, options.accessToken, new Date());
    await runChecks(
      mockRec.fetch,
      mockSettings,
      'ms-access-kai',
      options.mockNow ?? new Date('2026-10-23T12:00:00Z'),
    );

    return compareWireParity({
      provider: 'microsoft',
      live: liveRec.exchanges,
      mock: mockRec.exchanges,
      optionalPaths: MICROSOFT_OPTIONAL_PATHS,
    });
  } finally {
    await mockServer.close();
  }
}

export interface TodoistParityOptions {
  settings: TodoistSettings;
  accessToken: string;
  liveFetch?: FetchLike;
  mockNow?: Date;
}

/** Verifies `@embassys/mock-todoist` against a live Todoist account using the real connector. */
export async function verifyTodoistMockParity(
  options: TodoistParityOptions,
): Promise<ParityReport> {
  const liveFetch = options.liveFetch ?? ((input, init) => fetch(input, init));
  const mockServer = await startMockTodoist();
  try {
    const liveRec = recordWireFetch(liveFetch, classifyTodoistEndpoint);
    const mockRec = recordWireFetch(mockServer.fetch, classifyTodoistEndpoint);

    const runChecks = async (
      runFetch: FetchLike,
      settings: TodoistSettings,
      accessToken: string,
      now: Date,
    ) => {
      const account = await todoist.auth.identify({ accessToken }, runFetch);
      const context = testContext({
        settings,
        fetch: runFetch,
        connector: todoist,
        account,
        accessToken,
        now,
      });
      const listCap = capabilityOf(todoist.capabilities, 'tasks.list');
      await listCap.run(context, listCap.input.parse({ page_size: 10 }));
      const week = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
      await listCap.run(context, listCap.input.parse({ due_by: week, page_size: 10 }));
      await listCap.keep!.recall(context, listCap.input.parse({}), {
        ids: ['6j7mmxPF7RwHWp9D'],
        full: [],
      });
    };

    const mockSettings: TodoistSettings = {
      clientId: mockServer.provider.clientId,
      clientSecret: mockServer.provider.clientSecret,
    };
    await runChecks(liveRec.fetch, options.settings, options.accessToken, new Date());
    await runChecks(
      mockRec.fetch,
      mockSettings,
      'todoist-access-kai',
      options.mockNow ?? new Date('2026-10-23T12:00:00Z'),
    );

    return compareWireParity({
      provider: 'todoist',
      live: liveRec.exchanges,
      mock: mockRec.exchanges,
      optionalPaths: TODOIST_OPTIONAL_PATHS,
    });
  } finally {
    await mockServer.close();
  }
}

/** Verifies `@embassys/mock-echo` against the live echo endpoint (`LIVE_ECHO_URL` or Postman Echo). */
export async function verifyEchoMockParity(
  options: {
    echoUrl?: string;
    liveFetch?: FetchLike;
  } = {},
): Promise<ParityReport> {
  const base = (options.echoUrl ?? process.env.LIVE_ECHO_URL ?? 'https://postman-echo.com').replace(
    /\/+$/,
    '',
  );
  const liveFetch = options.liveFetch ?? ((input, init) => fetch(input, init));
  const mockServer = await startMockEcho();
  try {
    const classify = (method: string, url: URL) =>
      classifyEchoEndpoint(method, new URL(url.pathname + url.search, 'https://postman-echo.com'));
    const liveRec = recordWireFetch(liveFetch, classify);
    const mockRec = recordWireFetch(mockServer.fetch, classify);

    await liveRec.fetch(`${base}/get?name=parity&who=live`, {
      headers: { 'x-api-key': 'parity-check' },
    });
    await mockRec.fetch('https://postman-echo.com/get?name=parity&who=live', {
      headers: { 'x-api-key': 'parity-check' },
    });

    return compareWireParity({
      provider: 'echo',
      live: liveRec.exchanges,
      mock: mockRec.exchanges,
    });
  } finally {
    await mockServer.close();
  }
}

/**
 * Registry of live-vs-mock parity verifiers keyed by connector ID.
 * The connector mock invariant test enforces that every external HTTP
 * connector has an entry here and a matching `packages/mock-<id>` package.
 */
export const MOCK_PARITY_VERIFIERS = {
  google: verifyGoogleMockParity,
  microsoft: verifyMicrosoftMockParity,
  todoist: verifyTodoistMockParity,
} as const;

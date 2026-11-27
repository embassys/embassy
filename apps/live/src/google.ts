/**
 * The Google test account: fresh tokens from its stored refresh token, and
 * test events written to and removed from its primary calendar.
 */
import * as z from 'zod';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Adding events on the account's own calendars, which also lets the runner remove its test events. */
export const CALENDAR_EVENTS = 'https://www.googleapis.com/auth/calendar.events.owned';
/** Read-only mail, so a check can read the sign-in codes sent to the test address. */
export const GMAIL_READ = 'https://www.googleapis.com/auth/gmail.readonly';
/** The server's Docs scopes, so the docs check can run and delete the documents it created. */
export const DOCS = 'https://www.googleapis.com/auth/documents';
export const DRIVE_READ = 'https://www.googleapis.com/auth/drive.readonly';
export const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
/** Sending mail, so `send_email` can be tried for real. */
export const GMAIL_SEND = 'https://www.googleapis.com/auth/gmail.send';
export const CALENDAR_READ = 'https://www.googleapis.com/auth/calendar.events.readonly';
/** What a test account's refresh token must allow: everything the server asks Google for. */
export const TEST_SCOPES = [
  CALENDAR_READ,
  CALENDAR_EVENTS,
  GMAIL_READ,
  GMAIL_SEND,
  DOCS,
  DRIVE_READ,
  DRIVE_FILE,
];
/**
 * The broader scopes a token made before the server asked for the narrower
 * ones has instead, which cover them; Google also leaves `documents` out of
 * the granted list when `drive` is there.
 */
const COVERS: Record<string, string[]> = {
  'https://www.googleapis.com/auth/calendar.readonly': [CALENDAR_READ],
  'https://www.googleapis.com/auth/calendar.events': [CALENDAR_READ, CALENDAR_EVENTS],
  'https://www.googleapis.com/auth/drive': [DOCS, DRIVE_READ, DRIVE_FILE],
};
const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
/** Marks events this runner wrote, so a later run can remove leftovers. */
const MARKER = 'embassyLive';

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface GoogleTokens {
  accessToken: string;
  /** Present because the stored consent includes `openid`. */
  idToken: string;
  expiresAt: Date;
  scopes: string[];
}

const tokenResponse = z.object({
  access_token: z.string(),
  id_token: z.string().optional(),
  expires_in: z.number(),
  scope: z.string().default(''),
});

export async function refreshGoogle(
  client: GoogleClient,
  refreshToken: string,
): Promise<GoogleTokens> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Google refused the stored refresh token (${response.status}): ${text.slice(0, 200)}. ` +
        'Run `pnpm --filter @embassys/live google-login` again; Google expires refresh tokens ' +
        'after 7 days while the OAuth app is in Testing.',
    );
  }
  const body = tokenResponse.parse(JSON.parse(text));
  if (!body.id_token) throw new Error('Google sent no ID token; the consent must include openid');
  return {
    accessToken: body.access_token,
    idToken: body.id_token,
    expiresAt: new Date(Date.now() + body.expires_in * 1000),
    scopes: body.scope.split(' ').filter(Boolean),
  };
}

export interface SeedEvent {
  /** A stable key the cases refer to. */
  key: string;
  title: string;
  start: Date;
  end: Date;
  location?: string;
}

async function google(accessToken: string, url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${accessToken}`);
  headers.set('content-type', 'application/json');
  const response = await fetch(url, { ...init, headers });
  if (!response.ok && response.status !== 410) {
    throw new Error(`Google Calendar ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return response;
}

export async function seedEvents(
  accessToken: string,
  runId: string,
  events: SeedEvent[],
): Promise<void> {
  for (const event of events) {
    await google(accessToken, EVENTS_URL, {
      method: 'POST',
      body: JSON.stringify({
        summary: event.title,
        location: event.location,
        start: { dateTime: event.start.toISOString(), timeZone: 'UTC' },
        end: { dateTime: event.end.toISOString(), timeZone: 'UTC' },
        extendedProperties: { private: { [MARKER]: '1', embassyRun: runId } },
      }),
    });
  }
}

/** Reads one event of the primary calendar, as Google stores it. */
export async function getEvent(
  accessToken: string,
  id: string,
): Promise<{ summary?: string; start?: { dateTime?: string } }> {
  return (await (await google(accessToken, `${EVENTS_URL}/${encodeURIComponent(id)}`)).json()) as {
    summary?: string;
    start?: { dateTime?: string };
  };
}

/** Deletes one Drive file, such as a document a docs check created; one already gone is fine. */
export async function deleteFile(accessToken: string, id: string): Promise<void> {
  await google(accessToken, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** Deletes one event of the primary calendar; one already gone is fine. */
export async function deleteEvent(accessToken: string, id: string): Promise<void> {
  await google(accessToken, `${EVENTS_URL}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Deletes every event a live run wrote, this one's and any left by a crashed run. */
export async function removeSeededEvents(accessToken: string): Promise<number> {
  const url = new URL(EVENTS_URL);
  url.searchParams.set('privateExtendedProperty', `${MARKER}=1`);
  url.searchParams.set('maxResults', '250');
  url.searchParams.set('showDeleted', 'false');
  const page = (await (await google(accessToken, url.href)).json()) as { items?: { id: string }[] };
  for (const item of page.items ?? []) {
    await google(accessToken, `${EVENTS_URL}/${encodeURIComponent(item.id)}`, {
      method: 'DELETE',
    });
  }
  return page.items?.length ?? 0;
}

/** One cheap read per Google API the server calls, to find one not turned on in the project. */
const API_PROBES: { api: string; url: string }[] = [
  {
    api: 'Google Calendar API',
    url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1',
  },
  { api: 'Gmail API', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' },
  { api: 'Google Drive API', url: 'https://www.googleapis.com/drive/v3/about?fields=user' },
  // No document has this id, so a working API answers 404.
  { api: 'Google Docs API', url: 'https://docs.googleapis.com/v1/documents/embassy-live-probe' },
];

/**
 * What would stop the run partway, found before anything is deployed: a scope
 * the account's refresh token does not allow (make a new one with
 * `google-login`) or an API not turned on in the OAuth client's project.
 */
export async function googleProblems(tokens: GoogleTokens, account: string): Promise<string[]> {
  const problems: string[] = [];
  const granted = new Set(tokens.scopes.flatMap((scope) => [scope, ...(COVERS[scope] ?? [])]));
  const missing = TEST_SCOPES.filter((scope) => !granted.has(scope));
  if (missing.length)
    problems.push(
      `${account}'s refresh token does not allow ${missing.map((s) => s.split('/').at(-1)).join(', ')}; ` +
        'run `pnpm --filter @embassys/live google-login` for it and save the new token',
    );
  for (const probe of API_PROBES) {
    const response = await fetch(probe.url, {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    if (response.status !== 403) continue;
    const text = await response.text();
    if (/SERVICE_DISABLED|accessNotConfigured/.test(text))
      problems.push(
        `the ${probe.api} is not turned on in the OAuth client's Google Cloud project; turn it on in the console's API Library`,
      );
  }
  return problems;
}

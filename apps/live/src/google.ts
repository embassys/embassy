/**
 * The Google test account: fresh tokens from either a Workspace service account
 * (Domain-Wide Delegation, zero-human CI mode) or a stored OAuth refresh token,
 * plus seeding and reaping test Calendar events and Drive documents.
 */
import { createSign } from 'node:crypto';
import { SCOPES as CONNECTOR_SCOPES } from '@embassys/connector-google';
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
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
/** Marks events this runner wrote, so a later run can remove leftovers. */
export const MARKER = 'embassyLive';
/** Prefix for Drive documents this runner creates, so the janitor can remove leftovers. */
export const DOC_PREFIX = 'embassy-live-';

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface GoogleServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export type GoogleAuthConfig =
  | {
      mode: 'oauth';
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    }
  | {
      mode: 'service-account';
      serviceAccount: GoogleServiceAccount;
      subject: string;
      clientId: string;
      clientSecret: string;
    };

export interface GoogleTokens {
  mode: 'oauth' | 'service-account';
  accessToken: string;
  /** Present for OAuth refresh tokens (consent includes `openid`); absent for DWD tokens. */
  idToken?: string | undefined;
  expiresAt: Date;
  scopes: string[];
}

const serviceAccountSchema = z.object({
  client_email: z.string().email(),
  private_key: z.string().includes('PRIVATE KEY'),
  token_uri: z.url().optional(),
});

const tokenResponse = z.object({
  access_token: z.string(),
  id_token: z.string().optional(),
  expires_in: z.number(),
  scope: z.string().default(''),
});

/**
 * Parses a Google Cloud service account key from either raw JSON or base64-encoded JSON.
 */
export function parseServiceAccount(raw: string): GoogleServiceAccount {
  const trimmed = raw.trim();
  let jsonText = trimmed;
  if (!trimmed.startsWith('{')) {
    try {
      jsonText = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    } catch {
      throw new Error('LIVE_GOOGLE_SERVICE_ACCOUNT_JSON must be JSON or base64-encoded JSON');
    }
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch {
    throw new Error('LIVE_GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  const parsed = serviceAccountSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `LIVE_GOOGLE_SERVICE_ACCOUNT_JSON is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return {
    clientEmail: parsed.data.client_email,
    // Allow literal `\n` escapes when copied into a single-line env var.
    privateKey: parsed.data.private_key.replace(/\\n/g, '\n'),
    tokenUri: parsed.data.token_uri ?? TOKEN_URL,
  };
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Builds and RS256-signs an RFC 7523 JWT assertion for Google Workspace
 * Domain-Wide Delegation.
 */
export function signServiceAccountJwt(
  serviceAccount: GoogleServiceAccount,
  subject: string,
  scopes: readonly string[] = CONNECTOR_SCOPES,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: serviceAccount.clientEmail,
      sub: subject,
      scope: scopes.join(' '),
      aud: serviceAccount.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = b64url(signer.sign(serviceAccount.privateKey));
  return `${signingInput}.${signature}`;
}

/**
 * Mints a fresh access token via Google Workspace Domain-Wide Delegation
 * (no interactive sign-in and no expiring 7-day OAuth refresh tokens).
 */
export async function mintGoogleServiceAccount(
  serviceAccount: GoogleServiceAccount,
  subject: string,
  options: { scopes?: readonly string[]; fetch?: typeof fetch } = {},
): Promise<GoogleTokens> {
  const scopes = options.scopes ?? CONNECTOR_SCOPES;
  const http = options.fetch ?? fetch;
  const assertion = signServiceAccountJwt(serviceAccount, subject, scopes);
  const response = await http(serviceAccount.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Google refused the service account JWT for ${subject} (${response.status}): ${text.slice(0, 200)}. ` +
        'Confirm Domain-Wide Delegation is authorized in Google Workspace Admin for this service account and its scopes.',
    );
  }
  const body = tokenResponse.parse(JSON.parse(text));
  const granted = body.scope.split(' ').filter(Boolean);
  return {
    mode: 'service-account',
    accessToken: body.access_token,
    expiresAt: new Date(Date.now() + body.expires_in * 1000),
    scopes: granted.length ? granted : [...scopes],
  };
}

export async function refreshGoogle(
  client: GoogleClient,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GoogleTokens> {
  const response = await fetchImpl(TOKEN_URL, {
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
        'Run `pnpm --filter @embassys/live google-login` again (or switch to a Workspace service account via LIVE_GOOGLE_SERVICE_ACCOUNT_JSON).',
    );
  }
  const body = tokenResponse.parse(JSON.parse(text));
  if (!body.id_token) throw new Error('Google sent no ID token; the consent must include openid');
  return {
    mode: 'oauth',
    accessToken: body.access_token,
    idToken: body.id_token,
    expiresAt: new Date(Date.now() + body.expires_in * 1000),
    scopes: body.scope.split(' ').filter(Boolean),
  };
}

/** Acquires Google tokens using either Workspace DWD or an OAuth refresh token. */
export function acquireGoogleTokens(
  auth: GoogleAuthConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<GoogleTokens> {
  if (auth.mode === 'service-account') {
    return mintGoogleServiceAccount(auth.serviceAccount, auth.subject, { fetch: fetchImpl });
  }
  return refreshGoogle(
    { clientId: auth.clientId, clientSecret: auth.clientSecret },
    auth.refreshToken,
    fetchImpl,
  );
}

export interface SeedEvent {
  /** A stable key the cases refer to. */
  key: string;
  title: string;
  start: Date;
  end: Date;
  location?: string;
}

async function google(
  accessToken: string,
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
) {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${accessToken}`);
  headers.set('content-type', 'application/json');
  const response = await fetchImpl(url, { ...init, headers });
  if (!response.ok && response.status !== 410 && response.status !== 404) {
    throw new Error(`Google API ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return response;
}

export async function seedEvents(
  accessToken: string,
  runId: string,
  events: SeedEvent[],
): Promise<void> {
  const createdAt = String(Date.now());
  for (const event of events) {
    await google(accessToken, EVENTS_URL, {
      method: 'POST',
      body: JSON.stringify({
        summary: event.title,
        location: event.location,
        start: { dateTime: event.start.toISOString(), timeZone: 'UTC' },
        end: { dateTime: event.end.toISOString(), timeZone: 'UTC' },
        extendedProperties: {
          private: { [MARKER]: '1', embassyRun: runId, embassyCreatedAt: createdAt },
        },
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
  await google(accessToken, `${DRIVE_FILES_URL}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** Deletes one event of the primary calendar; one already gone is fine. */
export async function deleteEvent(accessToken: string, id: string): Promise<void> {
  await google(accessToken, `${EVENTS_URL}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface RemoveSeededOptions {
  /** Only remove items tagged with this run ID. */
  runId?: string | undefined;
  /** Exclude items tagged with this run ID (for startup reaping alongside active runs). */
  excludeRunId?: string | undefined;
  /** Only remove items older than this duration in ms. */
  olderThanMs?: number | undefined;
  nowMs?: number | undefined;
  dryRun?: boolean | undefined;
  fetch?: typeof fetch | undefined;
}

/** Deletes live-run Calendar events (all, one run's, or stale leftovers older than `olderThanMs`). */
export async function removeSeededEvents(
  accessToken: string,
  options: RemoveSeededOptions = {},
): Promise<number> {
  const http = options.fetch ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const url = new URL(EVENTS_URL);
  url.searchParams.set('privateExtendedProperty', `${MARKER}=1`);
  if (options.runId)
    url.searchParams.append('privateExtendedProperty', `embassyRun=${options.runId}`);
  url.searchParams.set('maxResults', '250');
  url.searchParams.set('showDeleted', 'false');
  const page = (await (await google(accessToken, url.href, {}, http)).json()) as {
    items?: {
      id: string;
      created?: string;
      extendedProperties?: { private?: Record<string, string> };
    }[];
  };
  let removed = 0;
  for (const item of page.items ?? []) {
    const props = item.extendedProperties?.private ?? {};
    if (options.excludeRunId && props.embassyRun === options.excludeRunId) continue;
    if (options.olderThanMs !== undefined) {
      const stamp = props.embassyCreatedAt
        ? Number(props.embassyCreatedAt)
        : item.created
          ? Date.parse(item.created)
          : 0;
      if (Number.isFinite(stamp) && nowMs - stamp < options.olderThanMs) continue;
    }
    if (!options.dryRun) {
      await google(
        accessToken,
        `${EVENTS_URL}/${encodeURIComponent(item.id)}`,
        { method: 'DELETE' },
        http,
      );
    }
    removed++;
  }
  return removed;
}

/** Deletes leftover Drive documents named `embassy-live-*` from crashed runs. */
export async function removeSeededDocs(
  accessToken: string,
  options: RemoveSeededOptions = {},
): Promise<number> {
  const http = options.fetch ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const query = options.runId
    ? `name = '${DOC_PREFIX}${options.runId.replace(/'/g, '')}' and trashed = false`
    : `name contains '${DOC_PREFIX}' and trashed = false`;
  const url = new URL(DRIVE_FILES_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('fields', 'files(id,name,createdTime)');
  url.searchParams.set('pageSize', '100');
  const page = (await (await google(accessToken, url.href, {}, http)).json()) as {
    files?: { id: string; name?: string; createdTime?: string }[];
  };
  let removed = 0;
  for (const file of page.files ?? []) {
    if (!file.name?.startsWith(DOC_PREFIX)) continue;
    if (options.excludeRunId && file.name === `${DOC_PREFIX}${options.excludeRunId}`) continue;
    if (options.olderThanMs !== undefined && file.createdTime) {
      const created = Date.parse(file.createdTime);
      if (Number.isFinite(created) && nowMs - created < options.olderThanMs) continue;
    }
    if (!options.dryRun) {
      await google(
        accessToken,
        `${DRIVE_FILES_URL}/${encodeURIComponent(file.id)}`,
        { method: 'DELETE' },
        http,
      );
    }
    removed++;
  }
  return removed;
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
 * the account's token does not allow or an API not turned on in the project.
 */
export async function googleProblems(tokens: GoogleTokens, account: string): Promise<string[]> {
  const problems: string[] = [];
  const granted = new Set(tokens.scopes.flatMap((scope) => [scope, ...(COVERS[scope] ?? [])]));
  const missing = TEST_SCOPES.filter((scope) => !granted.has(scope));
  if (missing.length)
    problems.push(
      `${account}'s token does not allow ${missing.map((s) => s.split('/').at(-1)).join(', ')}; ` +
        (tokens.mode === 'service-account'
          ? 'authorize those scopes for the service account in Google Workspace Domain-Wide Delegation'
          : 'run `pnpm --filter @embassys/live google-login` for it and save the new token'),
    );
  for (const probe of API_PROBES) {
    const response = await fetch(probe.url, {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    if (response.status !== 403) continue;
    const text = await response.text();
    if (/SERVICE_DISABLED|accessNotConfigured/.test(text))
      problems.push(
        `the ${probe.api} is not turned on in the Google Cloud project; turn it on in the console's API Library`,
      );
  }
  return problems;
}

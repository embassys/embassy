/**
 * In-memory mock HTTP server for Google OAuth2, Calendar v3, Gmail v1,
 * Drive v3 and Docs v1. Mirrors Google's real wire envelopes, status codes,
 * error payloads, PKCE verification, pagination and mutations.
 */
import { createHash } from 'node:crypto';
import {
  empty,
  json,
  originalHost,
  startMockServer,
  text,
  type MockProvider,
  type RunningMockServer,
  type StartMockOptions,
} from '@embassys/mock-provider';
import { people } from '@embassys/people';

export const GOOGLE_MOCK_HOSTS = [
  'accounts.google.com',
  'oauth2.googleapis.com',
  'openidconnect.googleapis.com',
  'www.googleapis.com',
  'gmail.googleapis.com',
  'docs.googleapis.com',
] as const;

const DOCUMENT_TYPE = 'application/vnd.google-apps.document';
const DEFAULT_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
];

export interface MockGoogleCalendar {
  id: string;
  summary: string;
  summaryOverride?: string;
  backgroundColor?: string;
  primary?: boolean;
  timeZone?: string;
  accessRole?: 'owner' | 'writer' | 'reader';
}

export interface MockGoogleEvent {
  id: string;
  calendarId?: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email: string }[];
  hangoutLink?: string;
}

export interface MockGoogleAttachment {
  id: string;
  filename: string;
  mimeType: string;
  content: Uint8Array;
}

export interface MockGoogleMessage {
  id: string;
  threadId?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  snippet: string;
  receivedAt: string;
  bodyText?: string;
  bodyHtml?: string;
  labelIds?: string[];
  attachments?: MockGoogleAttachment[];
}

export interface MockGoogleDocument {
  id: string;
  title: string;
  content: string;
  modifiedTime: string;
  trashed?: boolean;
}

export interface MockGoogleAccount {
  sub: string;
  email: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  calendars?: MockGoogleCalendar[];
  events?: MockGoogleEvent[];
  messages?: MockGoogleMessage[];
  documents?: MockGoogleDocument[];
}

export interface MockGoogleOptions {
  clientId?: string;
  clientSecret?: string;
  accounts?: MockGoogleAccount[];
  /** When false, GET /o/oauth2/v2/auth renders an HTML consent page instead of redirecting immediately. */
  autoApprove?: boolean;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge?: string;
  sub: string;
}

interface AccountState {
  sub: string;
  email: string;
  scopes: string[];
  calendars: MockGoogleCalendar[];
  events: MockGoogleEvent[];
  messages: MockGoogleMessage[];
  documents: MockGoogleDocument[];
}

function base64url(bytes: Uint8Array | Buffer | string): string {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sha256Base64url(value: string): string {
  return base64url(createHash('sha256').update(value).digest());
}

function googleErrorBody(
  code: number,
  message: string,
  reason: string,
  status = 'INVALID_ARGUMENT',
) {
  return {
    error: {
      code,
      message,
      errors: [{ message, domain: 'global', reason }],
      status,
    },
  };
}

/** Classifies a Google API URL into a canonical endpoint signature for wire parity checks. */
export function classifyGoogleEndpoint(method: string, url: URL): string | null {
  const host = url.host.toLowerCase();
  const path = url.pathname;
  if (
    host !== 'accounts.google.com' &&
    host !== 'oauth2.googleapis.com' &&
    host !== 'openidconnect.googleapis.com' &&
    host !== 'www.googleapis.com' &&
    host !== 'gmail.googleapis.com' &&
    host !== 'docs.googleapis.com'
  ) {
    return null;
  }
  if (path === '/o/oauth2/v2/auth') return `${method} /o/oauth2/v2/auth`;
  if (path === '/token') return `${method} /token`;
  if (path === '/revoke') return `${method} /revoke`;
  if (path === '/v1/userinfo') return `${method} /v1/userinfo`;
  if (path === '/calendar/v3/users/me/calendarList')
    return `${method} /calendar/v3/users/me/calendarList`;
  if (/^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(path))
    return `${method} /calendar/v3/calendars/:calendarId/events`;
  if (/^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/.test(path))
    return `${method} /calendar/v3/calendars/:calendarId/events/:eventId`;
  if (path === '/gmail/v1/users/me/messages') return `${method} /gmail/v1/users/me/messages`;
  if (path === '/gmail/v1/users/me/messages/send')
    return `${method} /gmail/v1/users/me/messages/send`;
  if (/^\/gmail\/v1\/users\/me\/messages\/[^/]+\/attachments\/[^/]+$/.test(path))
    return `${method} /gmail/v1/users/me/messages/:id/attachments/:attachmentId`;
  if (/^\/gmail\/v1\/users\/me\/messages\/[^/]+$/.test(path))
    return `${method} /gmail/v1/users/me/messages/:id`;
  if (path === '/drive/v3/files') return `${method} /drive/v3/files`;
  if (/^\/drive\/v3\/files\/[^/]+$/.test(path)) return `${method} /drive/v3/files/:id`;
  if (path === '/upload/drive/v3/files') return `${method} /upload/drive/v3/files`;
  if (/^\/v1\/documents\/[^/:]+:batchUpdate$/.test(path))
    return `${method} /v1/documents/:id:batchUpdate`;
  if (/^\/v1\/documents\/[^/]+$/.test(path)) return `${method} /v1/documents/:id`;
  return `${method} ${path}`;
}

function defaultSeedAccounts(): MockGoogleAccount[] {
  const teamCalendarId = 'team@group.calendar.google.com';
  return [
    {
      sub: 'google-sub-kai',
      email: people.kai.email,
      accessToken: 'google-access-kai',
      refreshToken: 'google-refresh-kai',
      calendars: [
        {
          id: people.kai.email,
          summary: people.kai.name,
          backgroundColor: '#4285f4',
          primary: true,
          timeZone: 'UTC',
        },
        {
          id: teamCalendarId,
          summary: 'Team',
          backgroundColor: '#f83a22',
          timeZone: 'UTC',
        },
      ],
      events: [
        {
          id: 'ev-standup',
          calendarId: 'primary',
          status: 'confirmed',
          summary: 'Standup',
          description: 'Daily sync',
          location: 'Room 4B',
          start: { dateTime: '2026-10-24T09:00:00Z', timeZone: 'UTC' },
          end: { dateTime: '2026-10-24T09:15:00Z', timeZone: 'UTC' },
          attendees: [{ email: people.ann.email }, { email: people.bob.email }],
          hangoutLink: 'https://meet.google.com/abc-defg-hij',
        },
        {
          id: 'ev-offsite',
          calendarId: 'primary',
          status: 'tentative',
          summary: 'Offsite',
          start: { date: '2026-10-26' },
          end: { date: '2026-10-27' },
        },
        {
          id: 'ev-planning',
          calendarId: teamCalendarId,
          status: 'confirmed',
          summary: 'Planning',
          start: { dateTime: '2026-10-25T09:00:00Z', timeZone: 'UTC' },
          end: { dateTime: '2026-10-25T10:00:00Z', timeZone: 'UTC' },
        },
      ],
      messages: [
        {
          id: 'msg-1',
          threadId: 'thread-1',
          from: `${people.ann.name} <${people.ann.email}>`,
          to: [people.kai.email],
          subject: 'Project kickoff',
          snippet: 'Notes from the project kickoff.',
          receivedAt: '2026-10-20T09:00:00Z',
          bodyText: 'Here are the notes from the project kickoff.',
          attachments: [
            {
              id: 'att-1',
              filename: 'notes.txt',
              mimeType: 'text/plain',
              content: new TextEncoder().encode('Kickoff attachment body.\n'),
            },
          ],
        },
        {
          id: 'msg-2',
          threadId: 'thread-2',
          from: `${people.bob.name} <${people.bob.email}>`,
          to: [people.kai.email],
          cc: [people.noor.email],
          subject: 'Invoice 42',
          snippet: 'Monthly invoice attached.',
          receivedAt: '2026-10-21T14:30:00Z',
          bodyText: 'Please review invoice 42.',
        },
      ],
      documents: [
        {
          id: 'doc-1',
          title: 'Project Plan',
          content: '# Project Plan\n\nShip the milestone.\n- Item one',
          modifiedTime: '2026-10-22T10:00:00.000Z',
        },
      ],
    },
    {
      sub: 'google-sub-noor',
      email: people.noor.email,
      accessToken: 'google-access-noor',
      refreshToken: 'google-refresh-noor',
      calendars: [
        {
          id: people.noor.email,
          summary: people.noor.name,
          backgroundColor: '#0b8043',
          primary: true,
          timeZone: 'UTC',
        },
      ],
      events: [
        {
          id: 'ev-noor-1',
          calendarId: 'primary',
          status: 'confirmed',
          summary: 'Design Review',
          location: 'Studio 2',
          start: { dateTime: '2026-10-24T13:00:00Z', timeZone: 'UTC' },
          end: { dateTime: '2026-10-24T14:00:00Z', timeZone: 'UTC' },
        },
      ],
      messages: [],
      documents: [],
    },
  ];
}

function eventStartMs(event: MockGoogleEvent): number {
  const raw = event.start.dateTime ?? (event.start.date ? `${event.start.date}T00:00:00Z` : '');
  return Date.parse(raw);
}

function eventEndMs(event: MockGoogleEvent): number {
  const raw = event.end.dateTime ?? (event.end.date ? `${event.end.date}T00:00:00Z` : '');
  return Date.parse(raw);
}

function toDocsBody(content: string) {
  const lines = content.split('\n');
  let index = 1;
  const blocks: Record<string, unknown>[] = [];
  for (const line of lines) {
    let textLine = line;
    let style: string | undefined;
    let bullet = false;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      style = `HEADING_${heading[1]!.length}`;
      textLine = heading[2]!;
    } else if (line.startsWith('- ')) {
      bullet = true;
      textLine = line.slice(2);
    }
    const runText = `${textLine}\n`;
    const startIndex = index;
    const endIndex = index + runText.length;
    index = endIndex;
    blocks.push({
      startIndex,
      endIndex,
      paragraph: {
        elements: [{ startIndex, endIndex, textRun: { content: runText } }],
        ...(style ? { paragraphStyle: { namedStyleType: style } } : {}),
        ...(bullet ? { bullet: { listId: 'list-1' } } : {}),
      },
    });
  }
  if (blocks.length === 0) {
    blocks.push({
      startIndex: 1,
      endIndex: 2,
      paragraph: { elements: [{ startIndex: 1, endIndex: 2, textRun: { content: '\n' } }] },
    });
  }
  return { content: blocks };
}

function matchesGmailQuery(message: MockGoogleMessage, q: string): boolean {
  const trimmed = q.trim();
  if (!trimmed) return true;
  const receivedSec = Math.floor(Date.parse(message.receivedAt) / 1000);
  for (const match of trimmed.matchAll(/after:(\d+)/g)) {
    if (receivedSec <= Number(match[1])) return false;
  }
  for (const match of trimmed.matchAll(/before:(\d+)/g)) {
    if (receivedSec >= Number(match[1])) return false;
  }
  const haystack = [
    message.from,
    ...message.to,
    ...(message.cc ?? []),
    message.subject,
    message.snippet,
    message.bodyText ?? '',
  ]
    .join(' ')
    .toLowerCase();
  for (const match of trimmed.matchAll(/(from|to|subject):"([^"]+)"/gi)) {
    const field = match[1]!.toLowerCase();
    const needle = match[2]!.toLowerCase();
    const target =
      field === 'from'
        ? message.from.toLowerCase()
        : field === 'to'
          ? message.to.join(' ').toLowerCase()
          : message.subject.toLowerCase();
    if (!target.includes(needle)) return false;
  }
  const bare = trimmed
    .replace(/(?:from|to|subject):"[^"]+"/gi, '')
    .replace(/(?:after|before):\d+/gi, '')
    .replace(/[()]/g, ' ')
    .replace(/\bOR\b/g, ' ')
    .trim();
  for (const match of bare.matchAll(/"([^"]+)"/g)) {
    if (!haystack.includes(match[1]!.toLowerCase())) return false;
  }
  return true;
}

function parseMultipartRelated(contentType: string, bodyText: string) {
  const boundaryMatch = /boundary=([^\s;]+)/i.exec(contentType);
  if (!boundaryMatch) return null;
  const boundary = boundaryMatch[1]!.replace(/^"|"$/g, '');
  const parts = bodyText
    .split(`--${boundary}`)
    .slice(1)
    .filter((p) => !p.startsWith('--'));
  if (parts.length < 2) return null;
  const extractBody = (raw: string) => {
    const idx = raw.indexOf('\r\n\r\n');
    const splitAt = idx >= 0 ? idx + 4 : raw.indexOf('\n\n') + 2;
    return raw.slice(splitAt).replace(/\r?\n$/, '');
  };
  const meta = JSON.parse(extractBody(parts[0]!)) as { name?: string; mimeType?: string };
  const markdown = extractBody(parts[1]!);
  return { meta, markdown };
}

function parseRawRfc5322(rawBase64Url: string) {
  const decoded = Buffer.from(
    rawBase64Url.replace(/-/g, '+').replace(/_/g, '/'),
    'base64',
  ).toString('utf8');
  const split = decoded.indexOf('\r\n\r\n');
  const headerPart = split >= 0 ? decoded.slice(0, split) : decoded;
  const bodyPart = split >= 0 ? decoded.slice(split + 4) : '';
  const headers = new Map<string, string>();
  for (const line of headerPart.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  let bodyText = bodyPart;
  if (headers.get('content-transfer-encoding')?.toLowerCase() === 'base64') {
    bodyText = Buffer.from(bodyPart.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  return {
    to: headers.get('to') ?? '',
    subject: headers.get('subject') ?? '',
    bodyText,
  };
}

export interface GoogleMockProvider extends MockProvider {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Registers or replaces a test account and returns its credentials. */
  seedAccount(account: MockGoogleAccount): { accessToken: string; refreshToken: string };
  /** Adds an event to an account's calendar. */
  addEvent(email: string, event: MockGoogleEvent): void;
  /** Adds an email message to an account's mailbox. */
  addMessage(email: string, message: MockGoogleMessage): void;
  /** Adds a Google Doc to an account's Drive. */
  addDocument(email: string, doc: MockGoogleDocument): void;
  /** Forces a specific endpoint (or `*`) to return a custom response once or persistently. */
  setFault(endpoint: string, responder: (() => Response) | null): void;
  /** Lists the current accounts for assertions. */
  getAccount(email: string): AccountState | undefined;
}

/** Creates an in-memory Google mock provider. */
export function createMockGoogle(options: MockGoogleOptions = {}): GoogleMockProvider {
  const clientId = options.clientId ?? 'mock-google.apps.googleusercontent.com';
  const clientSecret = options.clientSecret ?? 'mock-google-secret';
  const autoApprove = options.autoApprove ?? true;

  const accountsBySub = new Map<string, AccountState>();
  const accessTokens = new Map<string, { sub: string; scopes: string[] }>();
  const refreshTokens = new Map<string, { sub: string; scopes: string[] }>();
  const authCodes = new Map<string, AuthCodeRecord>();
  const faults = new Map<string, () => Response>();
  let seq = 1;

  function loadSeed() {
    accountsBySub.clear();
    accessTokens.clear();
    refreshTokens.clear();
    authCodes.clear();
    faults.clear();
    seq = 1;
    const seed = options.accounts ?? defaultSeedAccounts();
    for (const acc of seed) {
      seedAccount(acc);
    }
  }

  function seedAccount(account: MockGoogleAccount): { accessToken: string; refreshToken: string } {
    const scopes = account.scopes ?? [...DEFAULT_SCOPES];
    const state: AccountState = {
      sub: account.sub,
      email: account.email,
      scopes: [...scopes],
      calendars: structuredClone(
        account.calendars ?? [
          { id: account.email, summary: account.email, primary: true, timeZone: 'UTC' },
        ],
      ),
      events: structuredClone(account.events ?? []),
      messages: structuredClone(account.messages ?? []),
      documents: structuredClone(account.documents ?? []),
    };
    accountsBySub.set(account.sub, state);
    const accessToken = account.accessToken ?? `google-access-${account.sub}-${seq++}`;
    const refreshToken = account.refreshToken ?? `google-refresh-${account.sub}-${seq++}`;
    accessTokens.set(accessToken, { sub: account.sub, scopes: [...scopes] });
    refreshTokens.set(refreshToken, { sub: account.sub, scopes: [...scopes] });
    return { accessToken, refreshToken };
  }

  function accountByEmail(email: string): AccountState | undefined {
    for (const acc of accountsBySub.values()) {
      if (acc.email.toLowerCase() === email.toLowerCase()) return acc;
    }
    return undefined;
  }

  function authenticate(request: Request): { account: AccountState; scopes: string[] } | Response {
    const auth = request.headers.get('authorization');
    if (!auth?.startsWith('Bearer ')) {
      return json(
        googleErrorBody(
          401,
          'Request had invalid authentication credentials.',
          'authError',
          'UNAUTHENTICATED',
        ),
        401,
      );
    }
    const token = auth.slice('Bearer '.length).trim();
    const record = accessTokens.get(token);
    if (!record) {
      return json(googleErrorBody(401, 'Invalid Credentials', 'authError', 'UNAUTHENTICATED'), 401);
    }
    const account = accountsBySub.get(record.sub);
    if (!account) {
      return json(googleErrorBody(401, 'Account not found', 'authError', 'UNAUTHENTICATED'), 401);
    }
    return { account, scopes: record.scopes };
  }

  loadSeed();

  return {
    id: 'google',
    hosts: GOOGLE_MOCK_HOSTS,
    clientId,
    clientSecret,
    classify: classifyGoogleEndpoint,
    seedAccount,
    addEvent(email, event) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Google account: ${email}`);
      acc.events.push(structuredClone(event));
    },
    addMessage(email, message) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Google account: ${email}`);
      acc.messages.push(structuredClone(message));
    },
    addDocument(email, doc) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Google account: ${email}`);
      acc.documents.push(structuredClone(doc));
    },
    setFault(endpoint, responder) {
      if (responder === null) faults.delete(endpoint);
      else faults.set(endpoint, responder);
    },
    getAccount: accountByEmail,
    reset: loadSeed,

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const logicalHost = originalHost(request);
      const logicalUrl = new URL(url.pathname + url.search, `https://${logicalHost}`);
      const endpoint = classifyGoogleEndpoint(request.method, logicalUrl);

      const injected = (endpoint && faults.get(endpoint)) || faults.get('*');
      if (injected) return injected();

      const path = url.pathname;
      const method = request.method;

      // --- OAuth2 authorize ---
      if (path === '/o/oauth2/v2/auth' && method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const reqClientId = url.searchParams.get('client_id') ?? '';
        const scope = url.searchParams.get('scope') ?? DEFAULT_SCOPES.join(' ');
        const codeChallenge = url.searchParams.get('code_challenge') ?? undefined;
        const loginHint = url.searchParams.get('login_hint') ?? url.searchParams.get('account');
        const chosen =
          (loginHint ? accountByEmail(loginHint) : undefined) ?? [...accountsBySub.values()][0];
        if (!chosen || !redirectUri) {
          return json(
            { error: 'invalid_request', error_description: 'Missing redirect_uri or account' },
            400,
          );
        }
        if (reqClientId !== clientId) {
          return json({ error: 'invalid_client', error_description: 'Unknown client_id' }, 400);
        }
        const code = `google-code-${seq++}`;
        authCodes.set(code, {
          code,
          clientId: reqClientId,
          redirectUri,
          scope,
          ...(codeChallenge ? { codeChallenge } : {}),
          sub: chosen.sub,
        });
        const callback = new URL(redirectUri);
        callback.searchParams.set('code', code);
        if (state) callback.searchParams.set('state', state);
        if (autoApprove) {
          return new Response(null, { status: 302, headers: { location: callback.toString() } });
        }
        const links = [...accountsBySub.values()]
          .map(
            (acc) =>
              `<li><a href="${url.pathname}?${new URLSearchParams({
                ...Object.fromEntries(url.searchParams.entries()),
                login_hint: acc.email,
              }).toString()}">${acc.email}</a></li>`,
          )
          .join('');
        return text(
          `<!doctype html><html><body><h1>Mock Google Consent</h1><p><a id="approve" href="${callback.toString()}">Allow ${chosen.email}</a></p><ul>${links}</ul></body></html>`,
          200,
          'text/html; charset=utf-8',
        );
      }

      // --- OAuth2 token exchange & refresh ---
      if (path === '/token' && method === 'POST') {
        const params = new URLSearchParams(await request.text());
        const grantType = params.get('grant_type');
        const cid = params.get('client_id');
        const csec = params.get('client_secret');
        if (cid !== clientId || csec !== clientSecret) {
          return json(
            { error: 'invalid_client', error_description: 'Invalid client credentials' },
            401,
          );
        }
        if (grantType === 'authorization_code') {
          const code = params.get('code') ?? '';
          const redirectUri = params.get('redirect_uri') ?? '';
          const verifier = params.get('code_verifier') ?? '';
          const rec = authCodes.get(code);
          if (!rec || rec.redirectUri !== redirectUri || rec.clientId !== cid) {
            return json({ error: 'invalid_grant', error_description: 'Invalid code' }, 400);
          }
          if (rec.codeChallenge && sha256Base64url(verifier) !== rec.codeChallenge) {
            return json(
              { error: 'invalid_grant', error_description: 'PKCE verification failed' },
              400,
            );
          }
          authCodes.delete(code);
          const scopes = rec.scope.split(/\s+/).filter(Boolean);
          const accessToken = `google-access-${rec.sub}-${seq++}`;
          const refreshToken = `google-refresh-${rec.sub}-${seq++}`;
          accessTokens.set(accessToken, { sub: rec.sub, scopes });
          refreshTokens.set(refreshToken, { sub: rec.sub, scopes });
          return json({
            access_token: accessToken,
            expires_in: 3599,
            refresh_token: refreshToken,
            scope: scopes.join(' '),
            token_type: 'Bearer',
          });
        }
        if (grantType === 'refresh_token') {
          const rt = params.get('refresh_token') ?? '';
          const rec = refreshTokens.get(rt);
          if (!rec) {
            return json(
              { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
              400,
            );
          }
          const accessToken = `google-access-${rec.sub}-${seq++}`;
          accessTokens.set(accessToken, { sub: rec.sub, scopes: [...rec.scopes] });
          return json({
            access_token: accessToken,
            expires_in: 3599,
            scope: rec.scopes.join(' '),
            token_type: 'Bearer',
          });
        }
        return json({ error: 'unsupported_grant_type' }, 400);
      }

      // --- OAuth2 revoke ---
      if (path === '/revoke' && method === 'POST') {
        const params = new URLSearchParams(await request.text());
        const token = params.get('token') ?? url.searchParams.get('token') ?? '';
        const deleted = accessTokens.delete(token) || refreshTokens.delete(token);
        if (!deleted) {
          return json({ error: 'invalid_token', error_description: 'Token is not active' }, 400);
        }
        return json({});
      }

      // All remaining endpoints require Bearer authentication.
      const auth = authenticate(request);
      if (auth instanceof Response) return auth;
      const { account } = auth;

      // --- Userinfo ---
      if (path === '/v1/userinfo' && method === 'GET') {
        return json({ sub: account.sub, email: account.email, email_verified: true });
      }

      // --- Calendar List ---
      if (path === '/calendar/v3/users/me/calendarList' && method === 'GET') {
        const minRole = url.searchParams.get('minAccessRole');
        const rank: Record<string, number> = { reader: 1, writer: 2, owner: 3 };
        const required = minRole ? (rank[minRole] ?? 0) : 0;
        const items = account.calendars
          .filter((c) => (rank[c.accessRole ?? 'owner'] ?? 3) >= required)
          .map((c) => ({
            id: c.id,
            summary: c.summary,
            ...(c.summaryOverride ? { summaryOverride: c.summaryOverride } : {}),
            ...(c.backgroundColor ? { backgroundColor: c.backgroundColor } : {}),
            ...(c.primary ? { primary: true } : {}),
          }));
        return json({ items });
      }

      // --- Calendar Events list & insert ---
      const calEventsMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(path);
      if (calEventsMatch) {
        const rawCalId = decodeURIComponent(calEventsMatch[1]!);
        const cal =
          rawCalId === 'primary'
            ? (account.calendars.find((c) => c.primary) ?? account.calendars[0])
            : account.calendars.find((c) => c.id === rawCalId);
        const matchCalId = rawCalId === 'primary' ? 'primary' : rawCalId;

        if (method === 'GET') {
          const timeMin = url.searchParams.get('timeMin');
          const timeMax = url.searchParams.get('timeMax');
          const maxResults = Number(url.searchParams.get('maxResults') ?? 250);
          const pageToken = url.searchParams.get('pageToken');
          const fields = url.searchParams.get('fields') ?? '';
          const busyOnly = fields.includes('id,status,start,end') && !fields.includes('summary');
          const offset = pageToken ? Number(pageToken) : 0;

          const minMs = timeMin ? Date.parse(timeMin) : -Infinity;
          const maxMs = timeMax ? Date.parse(timeMax) : Infinity;

          const matching = account.events
            .filter((ev) => (ev.calendarId ?? 'primary') === matchCalId)
            .filter((ev) => {
              const s = eventStartMs(ev);
              const e = eventEndMs(ev);
              return e > minMs && s < maxMs;
            })
            .sort((a, b) => eventStartMs(a) - eventStartMs(b));

          const slice = matching.slice(offset, offset + maxResults);
          const nextOffset = offset + maxResults;
          const items = slice.map((ev) =>
            busyOnly
              ? { id: ev.id, status: ev.status ?? 'confirmed', start: ev.start, end: ev.end }
              : {
                  id: ev.id,
                  status: ev.status ?? 'confirmed',
                  ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
                  ...(ev.description !== undefined ? { description: ev.description } : {}),
                  ...(ev.location !== undefined ? { location: ev.location } : {}),
                  start: ev.start,
                  end: ev.end,
                  ...(ev.attendees ? { attendees: ev.attendees } : {}),
                  ...(ev.hangoutLink ? { hangoutLink: ev.hangoutLink } : {}),
                },
          );
          return json({
            timeZone: cal?.timeZone ?? 'UTC',
            ...(busyOnly ? {} : { summary: cal?.summary ?? account.email }),
            items,
            ...(nextOffset < matching.length ? { nextPageToken: String(nextOffset) } : {}),
          });
        }

        if (method === 'POST') {
          const body = (await request.json()) as {
            id?: string;
            summary?: string;
            description?: string;
            location?: string;
            start?: { dateTime?: string; date?: string; timeZone?: string };
            end?: { dateTime?: string; date?: string; timeZone?: string };
          };
          const id = body.id ?? `ev-${seq++}`;
          if (
            account.events.some((e) => e.id === id && (e.calendarId ?? 'primary') === matchCalId)
          ) {
            return json(
              googleErrorBody(
                409,
                'The requested identifier already exists.',
                'duplicate',
                'ALREADY_EXISTS',
              ),
              409,
            );
          }
          const created: MockGoogleEvent = {
            id,
            calendarId: matchCalId,
            status: 'confirmed',
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
            ...(body.location !== undefined ? { location: body.location } : {}),
            start: body.start ?? { dateTime: new Date().toISOString(), timeZone: 'UTC' },
            end: body.end ?? {
              dateTime: new Date(Date.now() + 1800_000).toISOString(),
              timeZone: 'UTC',
            },
          };
          account.events.push(created);
          return json({
            id: created.id,
            status: created.status,
            ...(created.summary !== undefined ? { summary: created.summary } : {}),
            ...(created.description !== undefined ? { description: created.description } : {}),
            ...(created.location !== undefined ? { location: created.location } : {}),
            start: created.start,
            end: created.end,
          });
        }
      }

      // --- Calendar Events get & delete ---
      const calEventMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(path);
      if (calEventMatch) {
        const rawCalId = decodeURIComponent(calEventMatch[1]!);
        const eventId = decodeURIComponent(calEventMatch[2]!);
        const matchCalId = rawCalId === 'primary' ? 'primary' : rawCalId;
        const idx = account.events.findIndex(
          (e) => e.id === eventId && (e.calendarId ?? 'primary') === matchCalId,
        );
        if (idx < 0) {
          return json(googleErrorBody(404, 'Not Found', 'notFound', 'NOT_FOUND'), 404);
        }
        if (method === 'DELETE') {
          account.events.splice(idx, 1);
          return empty(204);
        }
        if (method === 'PATCH') {
          const ev = account.events[idx]!;
          const body = (await request.json()) as {
            summary?: string;
            description?: string;
            location?: string;
            start?: { dateTime?: string; date?: string; timeZone?: string };
            end?: { dateTime?: string; date?: string; timeZone?: string };
          };
          if (body.summary !== undefined) ev.summary = body.summary;
          if (body.description !== undefined) ev.description = body.description;
          if (body.location !== undefined) ev.location = body.location;
          if (body.start) ev.start = body.start;
          if (body.end) ev.end = body.end;
          return json({
            id: ev.id,
            status: ev.status ?? 'confirmed',
            ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
            ...(ev.description !== undefined ? { description: ev.description } : {}),
            ...(ev.location !== undefined ? { location: ev.location } : {}),
            start: ev.start,
            end: ev.end,
            ...(ev.attendees ? { attendees: ev.attendees } : {}),
            ...(ev.hangoutLink ? { hangoutLink: ev.hangoutLink } : {}),
          });
        }
        if (method === 'GET') {
          const ev = account.events[idx]!;
          const fields = url.searchParams.get('fields') ?? '';
          const busyOnly = fields === 'id,status,start,end';
          return json(
            busyOnly
              ? { id: ev.id, status: ev.status ?? 'confirmed', start: ev.start, end: ev.end }
              : {
                  id: ev.id,
                  status: ev.status ?? 'confirmed',
                  ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
                  ...(ev.description !== undefined ? { description: ev.description } : {}),
                  ...(ev.location !== undefined ? { location: ev.location } : {}),
                  start: ev.start,
                  end: ev.end,
                  ...(ev.attendees ? { attendees: ev.attendees } : {}),
                  ...(ev.hangoutLink ? { hangoutLink: ev.hangoutLink } : {}),
                },
          );
        }
      }

      // --- Gmail list ---
      if (path === '/gmail/v1/users/me/messages' && method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const maxResults = Number(url.searchParams.get('maxResults') ?? 25);
        const pageToken = url.searchParams.get('pageToken');
        const offset = pageToken ? Number(pageToken) : 0;
        const matched = account.messages
          .filter((m) => matchesGmailQuery(m, q))
          .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
        const slice = matched.slice(offset, offset + maxResults);
        const nextOffset = offset + maxResults;
        return json({
          messages: slice.map((m) => ({ id: m.id, threadId: m.threadId ?? m.id })),
          ...(nextOffset < matched.length ? { nextPageToken: String(nextOffset) } : {}),
          resultSizeEstimate: matched.length,
        });
      }

      // --- Gmail send ---
      if (path === '/gmail/v1/users/me/messages/send' && method === 'POST') {
        const body = (await request.json()) as { raw?: string };
        const parsed = body.raw ? parseRawRfc5322(body.raw) : { to: '', subject: '', bodyText: '' };
        const id = `msg-sent-${seq++}`;
        const threadId = `thread-${seq++}`;
        account.messages.unshift({
          id,
          threadId,
          from: account.email,
          to: parsed.to ? [parsed.to] : [],
          subject: parsed.subject,
          snippet: parsed.bodyText.slice(0, 120),
          receivedAt: new Date().toISOString(),
          bodyText: parsed.bodyText,
        });
        return json({ id, threadId });
      }

      // --- Gmail attachment get ---
      const gmailAttMatch =
        /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
      if (gmailAttMatch && method === 'GET') {
        const msgId = decodeURIComponent(gmailAttMatch[1]!);
        const attId = decodeURIComponent(gmailAttMatch[2]!);
        const msg = account.messages.find((m) => m.id === msgId);
        const att = msg?.attachments?.find((a) => a.id === attId);
        if (!att) return json(googleErrorBody(404, 'Not Found', 'notFound', 'NOT_FOUND'), 404);
        return json({ size: att.content.byteLength, data: base64url(att.content) });
      }

      // --- Gmail message get ---
      const gmailMsgMatch = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(path);
      if (gmailMsgMatch && method === 'GET') {
        const msgId = decodeURIComponent(gmailMsgMatch[1]!);
        const msg = account.messages.find((m) => m.id === msgId);
        if (!msg) return json(googleErrorBody(404, 'Not Found', 'notFound', 'NOT_FOUND'), 404);
        const format = url.searchParams.get('format') ?? 'full';
        const headers = [
          { name: 'From', value: msg.from },
          { name: 'To', value: msg.to.join(', ') },
          ...(msg.cc?.length ? [{ name: 'Cc', value: msg.cc.join(', ') }] : []),
          { name: 'Subject', value: msg.subject },
          { name: 'Date', value: new Date(msg.receivedAt).toUTCString() },
        ];
        const internalDate = String(Date.parse(msg.receivedAt));
        const labelIds = msg.labelIds ?? ['INBOX'];
        if (format === 'metadata') {
          return json({
            id: msg.id,
            threadId: msg.threadId ?? msg.id,
            labelIds,
            snippet: msg.snippet,
            internalDate,
            payload: { headers },
          });
        }
        const parts: Record<string, unknown>[] = [];
        if (msg.bodyText !== undefined) {
          parts.push({
            mimeType: 'text/plain',
            body: { size: Buffer.byteLength(msg.bodyText, 'utf8'), data: base64url(msg.bodyText) },
          });
        }
        if (msg.bodyHtml !== undefined) {
          parts.push({
            mimeType: 'text/html',
            body: { size: Buffer.byteLength(msg.bodyHtml, 'utf8'), data: base64url(msg.bodyHtml) },
          });
        }
        for (const att of msg.attachments ?? []) {
          parts.push({
            mimeType: att.mimeType,
            filename: att.filename,
            body: { attachmentId: att.id, size: att.content.byteLength },
          });
        }
        return json({
          id: msg.id,
          threadId: msg.threadId ?? msg.id,
          labelIds,
          snippet: msg.snippet,
          internalDate,
          payload: {
            mimeType: 'multipart/mixed',
            headers,
            parts,
          },
        });
      }

      // --- Drive files list ---
      if (path === '/drive/v3/files' && method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const pageSize = Number(url.searchParams.get('pageSize') ?? 25);
        const pageToken = url.searchParams.get('pageToken');
        const offset = pageToken ? Number(pageToken) : 0;
        const textMatch = /fullText contains '((?:[^'\\]|\\.)*)'/.exec(q);
        const needle = textMatch
          ? textMatch[1]!.replace(/\\'/g, "'").replace(/\\\\/g, '\\').toLowerCase()
          : '';
        const fromMatch = /modifiedTime >= '([^']+)'/.exec(q);
        const toMatch = /modifiedTime < '([^']+)'/.exec(q);
        const fromMs = fromMatch ? Date.parse(`${fromMatch[1]}Z`) : -Infinity;
        const toMs = toMatch ? Date.parse(`${toMatch[1]}Z`) : Infinity;

        const matched = account.documents
          .filter((d) => !d.trashed)
          .filter(
            (d) =>
              !needle ||
              d.title.toLowerCase().includes(needle) ||
              d.content.toLowerCase().includes(needle),
          )
          .filter((d) => {
            const ms = Date.parse(d.modifiedTime);
            return ms >= fromMs && ms < toMs;
          })
          .sort((a, b) => Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime));

        const slice = matched.slice(offset, offset + pageSize);
        const nextOffset = offset + pageSize;
        return json({
          files: slice.map((d) => ({
            id: d.id,
            name: d.title,
            mimeType: DOCUMENT_TYPE,
            modifiedTime: d.modifiedTime,
            webViewLink: `https://docs.google.com/document/d/${encodeURIComponent(d.id)}/edit`,
            trashed: Boolean(d.trashed),
          })),
          ...(nextOffset < matched.length ? { nextPageToken: String(nextOffset) } : {}),
        });
      }

      // --- Drive multipart create ---
      if (path === '/upload/drive/v3/files' && method === 'POST') {
        const parsed = parseMultipartRelated(
          request.headers.get('content-type') ?? '',
          await request.text(),
        );
        if (!parsed) {
          return json(googleErrorBody(400, 'Invalid multipart upload', 'badRequest'), 400);
        }
        const id = `doc-${seq++}`;
        const doc: MockGoogleDocument = {
          id,
          title: parsed.meta.name ?? 'Untitled',
          content: parsed.markdown,
          modifiedTime: new Date().toISOString(),
        };
        account.documents.unshift(doc);
        return json({
          id: doc.id,
          name: doc.title,
          mimeType: DOCUMENT_TYPE,
          webViewLink: `https://docs.google.com/document/d/${encodeURIComponent(doc.id)}/edit`,
        });
      }

      // --- Drive file get & delete ---
      const driveFileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
      if (driveFileMatch) {
        const id = decodeURIComponent(driveFileMatch[1]!);
        const idx = account.documents.findIndex((d) => d.id === id);
        if (idx < 0)
          return json(googleErrorBody(404, 'File not found', 'notFound', 'NOT_FOUND'), 404);
        if (method === 'DELETE') {
          account.documents.splice(idx, 1);
          return empty(204);
        }
        if (method === 'GET') {
          const d = account.documents[idx]!;
          return json({
            id: d.id,
            name: d.title,
            mimeType: DOCUMENT_TYPE,
            modifiedTime: d.modifiedTime,
            webViewLink: `https://docs.google.com/document/d/${encodeURIComponent(d.id)}/edit`,
            trashed: Boolean(d.trashed),
          });
        }
      }

      // --- Docs batchUpdate ---
      const docsBatchMatch = /^\/v1\/documents\/([^/:]+):batchUpdate$/.exec(path);
      if (docsBatchMatch && method === 'POST') {
        const id = decodeURIComponent(docsBatchMatch[1]!);
        const doc = account.documents.find((d) => d.id === id && !d.trashed);
        if (!doc)
          return json(googleErrorBody(404, 'Document not found', 'notFound', 'NOT_FOUND'), 404);
        const body = (await request.json()) as {
          requests?: {
            insertText?: { text?: string };
            replaceAllText?: {
              containsText?: { text?: string; matchCase?: boolean };
              replaceText?: string;
            };
          }[];
        };
        for (const req of body.requests ?? []) {
          if (req.insertText?.text) {
            doc.content += req.insertText.text;
          }
          if (req.replaceAllText?.containsText?.text) {
            const find = req.replaceAllText.containsText.text;
            const replaceWith = req.replaceAllText.replaceText ?? '';
            const flags = req.replaceAllText.containsText.matchCase ? 'g' : 'gi';
            const escaped = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            doc.content = doc.content.replace(new RegExp(escaped, flags), replaceWith);
          }
        }
        doc.modifiedTime = new Date().toISOString();
        return json({ documentId: doc.id, replies: [{}] });
      }

      // --- Docs get ---
      const docsGetMatch = /^\/v1\/documents\/([^/]+)$/.exec(path);
      if (docsGetMatch && method === 'GET') {
        const id = decodeURIComponent(docsGetMatch[1]!);
        const doc = account.documents.find((d) => d.id === id && !d.trashed);
        if (!doc)
          return json(googleErrorBody(404, 'Document not found', 'notFound', 'NOT_FOUND'), 404);
        return json({
          documentId: doc.id,
          title: doc.title,
          body: toDocsBody(doc.content),
        });
      }

      return json(
        googleErrorBody(
          404,
          `Mock Google endpoint not implemented: ${method} ${path}`,
          'notFound',
          'NOT_FOUND',
        ),
        404,
      );
    },
  };
}

/** Starts a real local HTTP server running the Google mock provider. */
export function startMockGoogle(
  options: MockGoogleOptions & StartMockOptions = {},
): Promise<RunningMockServer<GoogleMockProvider>> {
  return startMockServer(createMockGoogle(options), options);
}

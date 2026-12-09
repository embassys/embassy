/**
 * In-memory mock HTTP server for Microsoft Entra v2.0 OAuth and Microsoft
 * Graph v1.0 (calendars, events, mail folders, messages, attachments and
 * sendMail). Mirrors Graph's real wire envelopes, OData nextLinks, UTC
 * timestamps, 202 Accepted sendMail, and AADSTS/Graph error shapes.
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

export const MICROSOFT_MOCK_HOSTS = ['login.microsoftonline.com', 'graph.microsoft.com'] as const;

const DEFAULT_SCOPES = [
  'openid',
  'email',
  'offline_access',
  'User.Read',
  'Calendars.ReadWrite',
  'Mail.Read',
  'Mail.Send',
];

export interface MockMicrosoftCalendar {
  id: string;
  name: string;
  hexColor?: string;
  isDefaultCalendar?: boolean;
  canEdit?: boolean;
}

export interface MockMicrosoftEvent {
  id: string;
  calendarId?: string;
  subject?: string;
  bodyText?: string;
  startUtc: string;
  endUtc: string;
  isAllDay?: boolean;
  isCancelled?: boolean;
  showAs?: 'busy' | 'tentative' | 'free';
  location?: string;
  attendees?: string[];
  joinUrl?: string;
  originalStartTimeZone?: string;
  transactionId?: string;
}

export interface MockMicrosoftAttachment {
  id: string;
  name: string;
  contentType: string;
  content: Uint8Array;
}

export interface MockMicrosoftMessage {
  id: string;
  subject: string;
  from: string;
  to: string[];
  cc?: string[];
  receivedDateTime: string;
  bodyPreview: string;
  bodyText: string;
  parentFolderId?: string;
  attachments?: MockMicrosoftAttachment[];
}

export interface MockMicrosoftAccount {
  id: string;
  email: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  calendars?: MockMicrosoftCalendar[];
  events?: MockMicrosoftEvent[];
  messages?: MockMicrosoftMessage[];
}

export interface MockMicrosoftOptions {
  clientId?: string;
  clientSecret?: string;
  accounts?: MockMicrosoftAccount[];
  autoApprove?: boolean;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge?: string;
  userId: string;
}

interface AccountState {
  id: string;
  email: string;
  scopes: string[];
  calendars: MockMicrosoftCalendar[];
  events: MockMicrosoftEvent[];
  messages: MockMicrosoftMessage[];
}

const DELETED_FOLDER_ID = 'folder-deleted-items';
const JUNK_FOLDER_ID = 'folder-junk-email';
const INBOX_FOLDER_ID = 'folder-inbox';
const SENT_FOLDER_ID = 'folder-sent-items';

function base64url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function sha256Base64url(value: string): string {
  return base64url(createHash('sha256').update(value).digest());
}

/** Graph UTC dateTime format without trailing Z (`2026-11-02T09:00:00.0000000`). */
function graphUtc(iso: string): string {
  const normalized = new Date(iso).toISOString();
  return `${normalized.slice(0, 19)}.0000000`;
}

function graphError(code: string, message: string, status: number): Response {
  return json({ error: { code, message } }, status);
}

/** Classifies a Microsoft Entra / Graph URL into a canonical endpoint signature for parity checks. */
export function classifyMicrosoftEndpoint(method: string, url: URL): string | null {
  const host = url.host.toLowerCase();
  const path = url.pathname;
  if (host !== 'login.microsoftonline.com' && host !== 'graph.microsoft.com') {
    return null;
  }
  if (/^\/[^/]+\/oauth2\/v2\.0\/authorize$/.test(path))
    return `${method} /:tenant/oauth2/v2.0/authorize`;
  if (/^\/[^/]+\/oauth2\/v2\.0\/token$/.test(path)) return `${method} /:tenant/oauth2/v2.0/token`;
  if (path === '/v1.0/me') return `${method} /v1.0/me`;
  if (path === '/v1.0/me/calendars') return `${method} /v1.0/me/calendars`;
  if (path === '/v1.0/me/calendar/calendarView') return `${method} /v1.0/me/calendar/calendarView`;
  if (/^\/v1\.0\/me\/calendars\/[^/]+\/calendarView$/.test(path))
    return `${method} /v1.0/me/calendars/:id/calendarView`;
  if (path === '/v1.0/me/calendar/events') return `${method} /v1.0/me/calendar/events`;
  if (/^\/v1\.0\/me\/calendars\/[^/]+\/events$/.test(path))
    return `${method} /v1.0/me/calendars/:id/events`;
  if (/^\/v1\.0\/me\/events\/[^/]+$/.test(path)) return `${method} /v1.0/me/events/:id`;
  if (/^\/v1\.0\/me\/mailFolders\/[^/]+$/.test(path)) return `${method} /v1.0/me/mailFolders/:name`;
  if (path === '/v1.0/me/messages') return `${method} /v1.0/me/messages`;
  if (/^\/v1\.0\/me\/messages\/[^/]+\/attachments$/.test(path))
    return `${method} /v1.0/me/messages/:id/attachments`;
  if (/^\/v1\.0\/me\/messages\/[^/]+\/attachments\/[^/]+$/.test(path))
    return `${method} /v1.0/me/messages/:id/attachments/:attachmentId`;
  if (/^\/v1\.0\/me\/messages\/[^/]+$/.test(path)) return `${method} /v1.0/me/messages/:id`;
  if (path === '/v1.0/me/sendMail') return `${method} /v1.0/me/sendMail`;
  return `${method} ${path}`;
}

function defaultSeedAccounts(): MockMicrosoftAccount[] {
  return [
    {
      id: 'ms-user-kai-0001',
      email: people.kai.email,
      accessToken: 'ms-access-kai',
      refreshToken: 'ms-refresh-kai',
      calendars: [
        {
          id: 'cal-default-kai',
          name: 'Calendar',
          hexColor: '#0078d4',
          isDefaultCalendar: true,
        },
        {
          id: 'cal-team-kai',
          name: 'Team',
          hexColor: '#107c10',
          isDefaultCalendar: false,
        },
      ],
      events: [
        {
          id: 'ms-ev-1',
          calendarId: 'cal-default-kai',
          subject: 'Standup',
          bodyText: 'Daily Outlook standup',
          startUtc: '2026-10-24T09:00:00Z',
          endUtc: '2026-10-24T09:30:00Z',
          showAs: 'busy',
          location: 'Room 2A',
          attendees: [people.ann.email, people.bob.email],
          joinUrl: 'https://teams.microsoft.com/l/meetup-join/mock',
          originalStartTimeZone: 'GMT Standard Time',
        },
        {
          id: 'ms-ev-2',
          calendarId: 'cal-default-kai',
          subject: 'Offsite',
          startUtc: '2026-10-26T00:00:00Z',
          endUtc: '2026-10-27T00:00:00Z',
          isAllDay: true,
          showAs: 'tentative',
          originalStartTimeZone: 'UTC',
        },
        {
          id: 'ms-ev-team',
          calendarId: 'cal-team-kai',
          subject: 'Team Planning',
          startUtc: '2026-10-25T11:00:00Z',
          endUtc: '2026-10-25T12:00:00Z',
          showAs: 'busy',
          originalStartTimeZone: 'UTC',
        },
      ],
      messages: [
        {
          id: 'ms-msg-1',
          subject: 'Project kickoff',
          from: people.ann.email,
          to: [people.kai.email],
          receivedDateTime: '2026-10-20T09:00:00Z',
          bodyPreview: 'Notes from the project kickoff.',
          bodyText: 'Here are the Outlook notes from the project kickoff.',
          parentFolderId: INBOX_FOLDER_ID,
          attachments: [
            {
              id: 'ms-att-1',
              name: 'summary.txt',
              contentType: 'text/plain',
              content: new TextEncoder().encode('Outlook attachment text.\n'),
            },
          ],
        },
        {
          id: 'ms-msg-deleted',
          subject: 'Deleted spam',
          from: people.bob.email,
          to: [people.kai.email],
          receivedDateTime: '2026-10-20T10:00:00Z',
          bodyPreview: 'In trash',
          bodyText: 'Should be excluded.',
          parentFolderId: DELETED_FOLDER_ID,
        },
      ],
    },
  ];
}

function matchesKql(msg: MockMicrosoftMessage, rawSearch: string): boolean {
  const unquoted = rawSearch.trim().replace(/^"|"$/g, '').replace(/\\"/g, '"');
  if (!unquoted) return true;
  const receivedDate = msg.receivedDateTime.slice(0, 10);
  for (const m of unquoted.matchAll(/received(>=|>|<=|<)(\d{4}-\d{2}-\d{2})/gi)) {
    const op = m[1]!;
    const day = m[2]!;
    if (op === '>=' && !(receivedDate >= day)) return false;
    if (op === '>' && !(receivedDate > day)) return false;
    if (op === '<=' && !(receivedDate <= day)) return false;
    if (op === '<' && !(receivedDate < day)) return false;
  }
  const haystack = [
    msg.from,
    ...msg.to,
    ...(msg.cc ?? []),
    msg.subject,
    msg.bodyPreview,
    msg.bodyText,
  ]
    .join(' ')
    .toLowerCase();
  const terms = unquoted
    .replace(/received(?:>=|>|<=|<)\d{4}-\d{2}-\d{2}/gi, '')
    .replace(/\b(?:AND|OR|NOT)\b/gi, ' ')
    .replace(/[()]/g, ' ')
    .trim();
  for (const m of terms.matchAll(/(?:(from|to|subject):)?"([^"]+)"/gi)) {
    const field = m[1]?.toLowerCase();
    const needle = m[2]!.toLowerCase();
    const target =
      field === 'from'
        ? msg.from.toLowerCase()
        : field === 'to'
          ? msg.to.join(' ').toLowerCase()
          : field === 'subject'
            ? msg.subject.toLowerCase()
            : haystack;
    if (!target.includes(needle)) return false;
  }
  return true;
}

function formatGraphEvent(ev: MockMicrosoftEvent, busyOnly: boolean) {
  const base = {
    id: ev.id,
    start: { dateTime: graphUtc(ev.startUtc), timeZone: 'UTC' },
    end: { dateTime: graphUtc(ev.endUtc), timeZone: 'UTC' },
    isAllDay: Boolean(ev.isAllDay),
    isCancelled: Boolean(ev.isCancelled),
    showAs: ev.showAs ?? 'busy',
    originalStartTimeZone: ev.originalStartTimeZone ?? 'UTC',
  };
  if (busyOnly) return base;
  return {
    ...base,
    subject: ev.subject ?? '',
    body: { contentType: 'text', content: ev.bodyText ?? '' },
    location: { displayName: ev.location ?? '' },
    attendees: (ev.attendees ?? []).map((address) => ({ emailAddress: { address } })),
    onlineMeeting: ev.joinUrl ? { joinUrl: ev.joinUrl } : null,
  };
}

function formatGraphMessage(msg: MockMicrosoftMessage, full: boolean) {
  const base = {
    id: msg.id,
    subject: msg.subject,
    from: { emailAddress: { address: msg.from } },
    toRecipients: msg.to.map((address) => ({ emailAddress: { address } })),
    ccRecipients: (msg.cc ?? []).map((address) => ({ emailAddress: { address } })),
    receivedDateTime: msg.receivedDateTime,
    bodyPreview: msg.bodyPreview,
    hasAttachments: (msg.attachments?.length ?? 0) > 0,
    parentFolderId: msg.parentFolderId ?? INBOX_FOLDER_ID,
  };
  if (!full) return base;
  return {
    ...base,
    body: { contentType: 'text', content: msg.bodyText },
  };
}

export interface MicrosoftMockProvider extends MockProvider {
  readonly clientId: string;
  readonly clientSecret: string;
  seedAccount(account: MockMicrosoftAccount): { accessToken: string; refreshToken: string };
  addEvent(email: string, event: MockMicrosoftEvent): void;
  addMessage(email: string, message: MockMicrosoftMessage): void;
  setFault(endpoint: string, responder: (() => Response) | null): void;
  getAccount(email: string): AccountState | undefined;
}

/** Creates an in-memory Microsoft Entra + Graph mock provider. */
export function createMockMicrosoft(options: MockMicrosoftOptions = {}): MicrosoftMockProvider {
  const clientId = options.clientId ?? '11111111-2222-3333-4444-555555555555';
  const clientSecret = options.clientSecret ?? 'mock-microsoft-secret';
  const autoApprove = options.autoApprove ?? true;

  const accountsById = new Map<string, AccountState>();
  const accessTokens = new Map<string, { userId: string; scopes: string[] }>();
  const refreshTokens = new Map<string, { userId: string; scopes: string[] }>();
  const authCodes = new Map<string, AuthCodeRecord>();
  const faults = new Map<string, () => Response>();
  let seq = 1;

  function loadSeed() {
    accountsById.clear();
    accessTokens.clear();
    refreshTokens.clear();
    authCodes.clear();
    faults.clear();
    seq = 1;
    for (const acc of options.accounts ?? defaultSeedAccounts()) {
      seedAccount(acc);
    }
  }

  function seedAccount(account: MockMicrosoftAccount) {
    const scopes = account.scopes ?? [...DEFAULT_SCOPES];
    const state: AccountState = {
      id: account.id,
      email: account.email,
      scopes: [...scopes],
      calendars: structuredClone(
        account.calendars ?? [
          { id: `cal-${account.id}`, name: 'Calendar', isDefaultCalendar: true },
        ],
      ),
      events: structuredClone(account.events ?? []),
      messages: structuredClone(account.messages ?? []),
    };
    accountsById.set(account.id, state);
    const accessToken = account.accessToken ?? `ms-access-${account.id}-${seq++}`;
    const refreshToken = account.refreshToken ?? `ms-refresh-${account.id}-${seq++}`;
    accessTokens.set(accessToken, { userId: account.id, scopes: [...scopes] });
    refreshTokens.set(refreshToken, { userId: account.id, scopes: [...scopes] });
    return { accessToken, refreshToken };
  }

  function accountByEmail(email: string): AccountState | undefined {
    for (const acc of accountsById.values()) {
      if (acc.email.toLowerCase() === email.toLowerCase()) return acc;
    }
    return undefined;
  }

  function authenticate(request: Request): { account: AccountState; scopes: string[] } | Response {
    const auth = request.headers.get('authorization');
    if (!auth?.startsWith('Bearer ')) {
      return graphError('InvalidAuthenticationToken', 'Missing bearer token.', 401);
    }
    const token = auth.slice('Bearer '.length).trim();
    const rec = accessTokens.get(token);
    if (!rec) return graphError('InvalidAuthenticationToken', 'Access token is invalid.', 401);
    const account = accountsById.get(rec.userId);
    if (!account) return graphError('InvalidAuthenticationToken', 'Account not found.', 401);
    return { account, scopes: rec.scopes };
  }

  loadSeed();

  return {
    id: 'microsoft',
    hosts: MICROSOFT_MOCK_HOSTS,
    clientId,
    clientSecret,
    classify: classifyMicrosoftEndpoint,
    seedAccount,
    addEvent(email, event) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Microsoft account: ${email}`);
      acc.events.push(structuredClone(event));
    },
    addMessage(email, message) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Microsoft account: ${email}`);
      acc.messages.push(structuredClone(message));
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
      const endpoint = classifyMicrosoftEndpoint(request.method, logicalUrl);

      const injected = (endpoint && faults.get(endpoint)) || faults.get('*');
      if (injected) return injected();

      const path = url.pathname;
      const method = request.method;

      // --- Entra OAuth2 authorize ---
      if (/^\/[^/]+\/oauth2\/v2\.0\/authorize$/.test(path) && method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const reqClientId = url.searchParams.get('client_id') ?? '';
        const scope = url.searchParams.get('scope') ?? DEFAULT_SCOPES.join(' ');
        const codeChallenge = url.searchParams.get('code_challenge') ?? undefined;
        const loginHint = url.searchParams.get('login_hint');
        const chosen =
          (loginHint ? accountByEmail(loginHint) : undefined) ?? [...accountsById.values()][0];
        if (!chosen || !redirectUri) {
          return json({ error: 'invalid_request' }, 400);
        }
        if (reqClientId !== clientId) {
          return json({ error: 'invalid_client', error_codes: [700016] }, 400);
        }
        const code = `ms-code-${seq++}`;
        authCodes.set(code, {
          code,
          clientId: reqClientId,
          redirectUri,
          scope,
          ...(codeChallenge ? { codeChallenge } : {}),
          userId: chosen.id,
        });
        const callback = new URL(redirectUri);
        callback.searchParams.set('code', code);
        if (state) callback.searchParams.set('state', state);
        if (autoApprove) {
          return new Response(null, { status: 302, headers: { location: callback.toString() } });
        }
        return text(
          `<!doctype html><html><body><h1>Mock Microsoft Consent</h1><a id="approve" href="${callback.toString()}">Allow ${chosen.email}</a></body></html>`,
          200,
          'text/html; charset=utf-8',
        );
      }

      // --- Entra OAuth2 token ---
      if (/^\/[^/]+\/oauth2\/v2\.0\/token$/.test(path) && method === 'POST') {
        const params = new URLSearchParams(await request.text());
        const grantType = params.get('grant_type');
        const cid = params.get('client_id');
        const csec = params.get('client_secret');
        if (cid !== clientId || csec !== clientSecret) {
          return json({ error: 'invalid_client', error_codes: [7000215] }, 401);
        }
        if (grantType === 'authorization_code') {
          const code = params.get('code') ?? '';
          const redirectUri = params.get('redirect_uri') ?? '';
          const verifier = params.get('code_verifier') ?? '';
          const rec = authCodes.get(code);
          if (!rec || rec.redirectUri !== redirectUri || rec.clientId !== cid) {
            return json({ error: 'invalid_grant', error_codes: [70008] }, 400);
          }
          if (rec.codeChallenge && sha256Base64url(verifier) !== rec.codeChallenge) {
            return json({ error: 'invalid_grant', error_codes: [70008] }, 400);
          }
          authCodes.delete(code);
          const scopes = rec.scope.split(/\s+/).filter(Boolean);
          const accessToken = `ms-access-${rec.userId}-${seq++}`;
          const refreshToken = `ms-refresh-${rec.userId}-${seq++}`;
          accessTokens.set(accessToken, { userId: rec.userId, scopes });
          refreshTokens.set(refreshToken, { userId: rec.userId, scopes });
          return json({
            token_type: 'Bearer',
            scope: scopes.join(' '),
            expires_in: 3599,
            access_token: accessToken,
            refresh_token: refreshToken,
          });
        }
        if (grantType === 'refresh_token') {
          const rt = params.get('refresh_token') ?? '';
          const rec = refreshTokens.get(rt);
          if (!rec) {
            return json({ error: 'invalid_grant', error_codes: [700082] }, 400);
          }
          const accessToken = `ms-access-${rec.userId}-${seq++}`;
          const nextRefresh = `ms-refresh-${rec.userId}-${seq++}`;
          accessTokens.set(accessToken, { userId: rec.userId, scopes: [...rec.scopes] });
          refreshTokens.set(nextRefresh, { userId: rec.userId, scopes: [...rec.scopes] });
          return json({
            token_type: 'Bearer',
            scope: rec.scopes.join(' '),
            expires_in: 3599,
            access_token: accessToken,
            refresh_token: nextRefresh,
          });
        }
        return json({ error: 'unsupported_grant_type' }, 400);
      }

      // Authenticated Graph endpoints.
      const auth = authenticate(request);
      if (auth instanceof Response) return auth;
      const { account } = auth;

      // --- /v1.0/me ---
      if (path === '/v1.0/me' && method === 'GET') {
        return json({
          id: account.id,
          mail: account.email,
          userPrincipalName: account.email,
          businessPhones: [],
        });
      }

      // --- /v1.0/me/calendars ---
      if (path === '/v1.0/me/calendars' && method === 'GET') {
        const top = Number(url.searchParams.get('$top') ?? 50);
        const skip = Number(url.searchParams.get('$skip') ?? 0);
        const select = url.searchParams.get('$select') ?? '';
        const includeCanEdit = !select || select.includes('canEdit');
        const slice = account.calendars.slice(skip, skip + top);
        const nextSkip = skip + top;
        return json({
          value: slice.map((c) => ({
            id: c.id,
            name: c.name,
            hexColor: c.hexColor ?? '',
            isDefaultCalendar: Boolean(c.isDefaultCalendar),
            ...(includeCanEdit ? { canEdit: c.canEdit ?? true } : {}),
          })),
          ...(nextSkip < account.calendars.length
            ? {
                '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/calendars?$skip=${nextSkip}`,
              }
            : {}),
        });
      }

      // --- Calendar view (default or specific calendar) ---
      const viewMatch = /^\/v1\.0\/me\/(?:calendar|calendars\/([^/]+))\/calendarView$/.exec(path);
      if (viewMatch && method === 'GET') {
        const defaultCal =
          account.calendars.find((c) => c.isDefaultCalendar) ?? account.calendars[0];
        const calId = viewMatch[1] ? decodeURIComponent(viewMatch[1]) : defaultCal?.id;
        const startMs = Date.parse(url.searchParams.get('startDateTime') ?? '') || -Infinity;
        const endMs = Date.parse(url.searchParams.get('endDateTime') ?? '') || Infinity;
        const top = Number(url.searchParams.get('$top') ?? 25);
        const skip = Number(url.searchParams.get('$skip') ?? 0);
        const select = url.searchParams.get('$select') ?? '';
        const busyOnly = !select.includes('subject');

        const matching = account.events
          .filter((ev) => (ev.calendarId ?? defaultCal?.id) === calId)
          .filter((ev) => Date.parse(ev.endUtc) > startMs && Date.parse(ev.startUtc) < endMs)
          .sort((a, b) => Date.parse(a.startUtc) - Date.parse(b.startUtc));

        const slice = matching.slice(skip, skip + top);
        const nextSkip = skip + top;
        return json({
          value: slice.map((ev) => formatGraphEvent(ev, busyOnly)),
          ...(nextSkip < matching.length
            ? {
                '@odata.nextLink': `https://graph.microsoft.com${path}?$skip=${nextSkip}`,
              }
            : {}),
        });
      }

      // --- Create event ---
      const createEvMatch = /^\/v1\.0\/me\/(?:calendar|calendars\/([^/]+))\/events$/.exec(path);
      if (createEvMatch && method === 'POST') {
        const defaultCal =
          account.calendars.find((c) => c.isDefaultCalendar) ?? account.calendars[0];
        const calId = createEvMatch[1] ? decodeURIComponent(createEvMatch[1]) : defaultCal?.id;
        const body = (await request.json()) as {
          subject?: string;
          body?: { content?: string };
          start?: { dateTime: string };
          end?: { dateTime: string };
          transactionId?: string;
        };
        if (body.transactionId) {
          const existing = account.events.find((e) => e.transactionId === body.transactionId);
          if (existing) return json(formatGraphEvent(existing, false), 201);
        }
        const toIso = (dt: string) => (dt.endsWith('Z') ? dt : `${dt}Z`);
        const created: MockMicrosoftEvent = {
          id: `ms-ev-${seq++}`,
          calendarId: calId,
          subject: body.subject ?? '',
          bodyText: body.body?.content ?? '',
          startUtc: body.start ? toIso(body.start.dateTime) : new Date().toISOString(),
          endUtc: body.end
            ? toIso(body.end.dateTime)
            : new Date(Date.now() + 1800_000).toISOString(),
          showAs: 'busy',
          originalStartTimeZone: 'UTC',
          ...(body.transactionId ? { transactionId: body.transactionId } : {}),
        };
        account.events.push(created);
        return json(formatGraphEvent(created, false), 201);
      }

      // --- Get / Delete event ---
      const evMatch = /^\/v1\.0\/me\/events\/([^/]+)$/.exec(path);
      if (evMatch) {
        const id = decodeURIComponent(evMatch[1]!);
        const idx = account.events.findIndex((e) => e.id === id);
        if (idx < 0)
          return graphError('ErrorItemNotFound', 'The specified object was not found.', 404);
        if (method === 'DELETE') {
          account.events.splice(idx, 1);
          return empty(204);
        }
        if (method === 'PATCH') {
          const ev = account.events[idx]!;
          const body = (await request.json()) as {
            subject?: string;
            body?: { content?: string };
            location?: { displayName?: string };
            start?: { dateTime: string };
            end?: { dateTime: string };
          };
          const toIso = (dt: string) => (dt.endsWith('Z') ? dt : `${dt}Z`);
          if (body.subject !== undefined) ev.subject = body.subject;
          if (body.body?.content !== undefined) ev.bodyText = body.body.content;
          if (body.location?.displayName !== undefined) ev.location = body.location.displayName;
          if (body.start?.dateTime) ev.startUtc = toIso(body.start.dateTime);
          if (body.end?.dateTime) ev.endUtc = toIso(body.end.dateTime);
          return json(formatGraphEvent(ev, false));
        }
        if (method === 'GET') {
          const select = url.searchParams.get('$select') ?? '';
          const busyOnly = select !== '' && !select.includes('subject');
          return json(formatGraphEvent(account.events[idx]!, busyOnly));
        }
      }

      // --- Mail folders ---
      const folderMatch = /^\/v1\.0\/me\/mailFolders\/([^/]+)$/.exec(path);
      if (folderMatch && method === 'GET') {
        const name = decodeURIComponent(folderMatch[1]!).toLowerCase();
        const ids: Record<string, string> = {
          deleteditems: DELETED_FOLDER_ID,
          junkemail: JUNK_FOLDER_ID,
          inbox: INBOX_FOLDER_ID,
          sentitems: SENT_FOLDER_ID,
        };
        const id = ids[name];
        if (!id) return graphError('ErrorItemNotFound', 'Folder not found.', 404);
        return json({ id });
      }

      // --- Mail search ---
      if (path === '/v1.0/me/messages' && method === 'GET') {
        const search = url.searchParams.get('$search') ?? '';
        const top = Number(url.searchParams.get('$top') ?? 25);
        const skip = Number(url.searchParams.get('$skip') ?? 0);
        const matched = account.messages
          .filter((m) => matchesKql(m, search))
          .sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime));
        const slice = matched.slice(skip, skip + top);
        const nextSkip = skip + top;
        return json({
          value: slice.map((m) => formatGraphMessage(m, false)),
          ...(nextSkip < matched.length
            ? {
                '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?$skip=${nextSkip}`,
              }
            : {}),
        });
      }

      // --- Attachment download ---
      const attGetMatch = /^\/v1\.0\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
      if (attGetMatch && method === 'GET') {
        const msgId = decodeURIComponent(attGetMatch[1]!);
        const attId = decodeURIComponent(attGetMatch[2]!);
        const msg = account.messages.find((m) => m.id === msgId);
        const att = msg?.attachments?.find((a) => a.id === attId);
        if (!att) return graphError('ErrorItemNotFound', 'Attachment not found.', 404);
        return json({
          '@odata.type': '#microsoft.graph.fileAttachment',
          id: att.id,
          name: att.name,
          contentType: att.contentType,
          // Matches Graph's real behavior where `size` includes property overhead (>= byteLength).
          size: att.content.byteLength + 64,
          contentBytes: Buffer.from(att.content).toString('base64'),
        });
      }

      // --- Attachments list ---
      const attListMatch = /^\/v1\.0\/me\/messages\/([^/]+)\/attachments$/.exec(path);
      if (attListMatch && method === 'GET') {
        const msgId = decodeURIComponent(attListMatch[1]!);
        const msg = account.messages.find((m) => m.id === msgId);
        if (!msg) return graphError('ErrorItemNotFound', 'Message not found.', 404);
        return json({
          value: (msg.attachments ?? []).map((att) => ({
            '@odata.type': '#microsoft.graph.fileAttachment',
            id: att.id,
            name: att.name,
            contentType: att.contentType,
            size: att.content.byteLength + 64,
          })),
        });
      }

      // --- Single message get ---
      const msgMatch = /^\/v1\.0\/me\/messages\/([^/]+)$/.exec(path);
      if (msgMatch && method === 'GET') {
        const msgId = decodeURIComponent(msgMatch[1]!);
        const msg = account.messages.find((m) => m.id === msgId);
        if (!msg) return graphError('ErrorItemNotFound', 'Message not found.', 404);
        const select = url.searchParams.get('$select') ?? '';
        const full = select === '' || select.includes('body');
        return json(formatGraphMessage(msg, full));
      }

      // --- sendMail (202 Accepted, empty body) ---
      if (path === '/v1.0/me/sendMail' && method === 'POST') {
        const payload = (await request.json()) as {
          message?: {
            subject?: string;
            body?: { content?: string };
            toRecipients?: { emailAddress?: { address?: string } }[];
          };
        };
        const to = (payload.message?.toRecipients ?? [])
          .map((r) => r.emailAddress?.address)
          .filter((v): v is string => Boolean(v));
        account.messages.unshift({
          id: `ms-sent-${seq++}`,
          subject: payload.message?.subject ?? '',
          from: account.email,
          to,
          receivedDateTime: new Date().toISOString(),
          bodyPreview: (payload.message?.body?.content ?? '').slice(0, 120),
          bodyText: payload.message?.body?.content ?? '',
          parentFolderId: SENT_FOLDER_ID,
        });
        return empty(202);
      }

      return graphError(
        'ErrorItemNotFound',
        `Mock Microsoft endpoint not implemented: ${method} ${path}`,
        404,
      );
    },
  };
}

/** Starts a real local HTTP server running the Microsoft mock provider. */
export function startMockMicrosoft(
  options: MockMicrosoftOptions & StartMockOptions = {},
): Promise<RunningMockServer<MicrosoftMockProvider>> {
  return startMockServer(createMockMicrosoft(options), options);
}

/**
 * Connecting a Google account with the tenant's own OAuth client
 * (authorization code flow with PKCE and offline access), on the SDK's
 * `oauth2Auth`.
 */
import { oauth2Auth, type KindId } from '@embassys/connector-sdk';
import * as z from 'zod';
import { googleError } from './api.ts';
import type { GoogleSettings } from './settings.ts';

export const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

/** Reading events (`read_calendar`): events only, not calendar settings or sharing. */
export const CALENDAR_READ = 'https://www.googleapis.com/auth/calendar.events.readonly';
/** Adding, changing and deleting events (`write_calendar`, `update_calendar`), only on calendars the owner owns. */
export const CALENDAR_EVENTS = 'https://www.googleapis.com/auth/calendar.events.owned';
/**
 * Listing the owner's calendars, so a read covers every one of them (D242):
 * their IDs, names and colours, not their events or sharing.
 */
export const CALENDAR_LIST = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly';
/** Reading mail (`read_email`). A restricted scope: Google shows its unverified-app screen. */
export const GMAIL_READ = 'https://www.googleapis.com/auth/gmail.readonly';
/** Sending mail (`send_email`). Sensitive, not restricted. */
export const GMAIL_SEND = 'https://www.googleapis.com/auth/gmail.send';
/**
 * Archiving, deleting to the trash and labelling mail (`update_email`,
 * D261), asked for only while the settings' `gmailChanges` is on. Restricted,
 * like reading, and verified by Google on its own; it never deletes a message
 * for good.
 */
export const GMAIL_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
/** Reading and writing documents (`read_doc`, `write_doc`). */
export const DOCS = 'https://www.googleapis.com/auth/documents';
/** Finding documents: a Drive search, read-only. Restricted, like Gmail. */
export const DRIVE_READ = 'https://www.googleapis.com/auth/drive.readonly';
/** Creating documents (Drive's Markdown import): only files this app creates. */
export const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
/** The kinds of data Google serves. */
type GoogleKind = 'calendar' | 'email' | 'document';
/** Each kind of data's scopes, the first being the one reading needs. */
const KIND_SCOPES: Record<GoogleKind, string[]> = {
  calendar: [CALENDAR_READ, CALENDAR_EVENTS, CALENDAR_LIST],
  email: [GMAIL_READ, GMAIL_SEND],
  document: [DOCS, DRIVE_READ, DRIVE_FILE],
};
/**
 * Broader scopes Google may list instead of a reading scope: it leaves out a
 * scope a broader one it granted covers, as for an account connected before
 * Embassys asked for the narrower ones.
 */
const COVERED_BY: Record<string, string[]> = {
  [GMAIL_READ]: [GMAIL_MODIFY, 'https://mail.google.com/'],
  [CALENDAR_READ]: [
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar',
  ],
  [DOCS]: ['https://www.googleapis.com/auth/drive'],
};
const KIND_NAMES: Record<GoogleKind, string> = {
  calendar: 'Calendar',
  email: 'Gmail',
  document: 'Google Docs',
};

/**
 * What a connection asks for: sign-in identity plus the scopes of each kind
 * of data, and Gmail's changes when the settings turn them on (D261).
 */
export function scopesFor(kinds: readonly KindId[], settings?: GoogleSettings): string[] {
  return [
    'openid',
    'email',
    ...kinds.flatMap((kind) => (kind in KIND_SCOPES ? KIND_SCOPES[kind as GoogleKind] : [])),
    ...(kinds.includes('email') && settings?.gmailChanges === true ? [GMAIL_MODIFY] : []),
  ];
}

/** What connecting everything asks for. */
export const SCOPES = scopesFor(['calendar', 'email', 'document']);

const userinfo = z.object({ sub: z.string().min(1), email: z.string().optional() });

export const googleAuth = oauth2Auth<GoogleSettings>({
  authorizeUrl: (settings) => settings.authorizeUrl ?? AUTHORIZE_URL,
  tokenUrl: TOKEN_URL,
  revokeUrl: REVOKE_URL,
  client: (settings) => ({ id: settings.clientId, secret: settings.clientSecret }),
  scopes: scopesFor,
  extraParams: {
    // A refresh token, and the consent screen every time so Google sends one again.
    // The account picker first, so an owner can connect a second Google account
    // instead of Google reusing the one the browser is signed in to.
    access_type: 'offline',
    prompt: 'select_account consent',
    // Keeps what the account already allowed, so connecting one more kind adds to it.
    include_granted_scopes: 'true',
  },
  mapError: googleError,

  async identify(http) {
    const user = await http.json(USERINFO_URL, { schema: userinfo, what: 'userinfo' });
    return { subject: user.sub, label: user.email ?? user.sub };
  },

  checkScopes(scopes, kinds) {
    // Google lets the owner untick scopes on the consent screen. Reading is
    // needed: calendar when connecting everything, else the one kind asked
    // for. Without the others, their tools answer insufficient_scope.
    const kind = kinds.includes('calendar') ? 'calendar' : kinds[0];
    if (!kind || !(kind in KIND_SCOPES)) return null;
    const read = KIND_SCOPES[kind as GoogleKind][0]!;
    if ([read, ...(COVERED_BY[read] ?? [])].some((scope) => scopes.includes(scope))) return null;
    return `${KIND_NAMES[kind as GoogleKind]} access was not granted. Connect again and allow it.`;
  },
});

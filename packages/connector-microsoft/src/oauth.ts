/**
 * Connecting a Microsoft account (work, school or personal) with the
 * tenant's own Microsoft Entra app: the authorization code flow with PKCE on
 * the Microsoft identity platform's v2.0 endpoints, on the SDK's `oauth2Auth`.
 */
import { oauth2Auth, type KindId } from '@embassys/connector-sdk';
import * as z from 'zod';
import { GRAPH, microsoftError } from './api.ts';
import type { MicrosoftSettings } from './settings.ts';

export const LOGIN = 'https://login.microsoftonline.com';

/** Reading, adding, changing and deleting events (`read_calendar`, `write_calendar`, `update_calendar`). */
export const CALENDARS_READ_WRITE = 'Calendars.ReadWrite';
/** Reading mail (`read_email`). */
export const MAIL_READ = 'Mail.Read';
/** Sending mail (`send_email`). */
export const MAIL_SEND = 'Mail.Send';
/** Archiving, deleting to Deleted Items, categorizing and marking mail (`update_email`, D261). */
export const MAIL_READ_WRITE = 'Mail.ReadWrite';
/** Naming the account (`/me`). */
export const USER_READ = 'User.Read';

/** The kinds of data Outlook serves. */
type MicrosoftKind = 'calendar' | 'email';
/** Each kind of data's Graph permissions, the first being the one reading needs. */
const KIND_SCOPES: Record<MicrosoftKind, string[]> = {
  calendar: [CALENDARS_READ_WRITE],
  email: [MAIL_READ, MAIL_SEND, MAIL_READ_WRITE],
};
/** Permissions that also read the kind, should an organization's admin grant those instead. */
const READS: Record<MicrosoftKind, string[]> = {
  calendar: ['Calendars.Read', CALENDARS_READ_WRITE],
  email: [MAIL_READ, MAIL_READ_WRITE],
};
const KIND_NAMES: Record<MicrosoftKind, string> = {
  calendar: 'Outlook calendar',
  email: 'Outlook mail',
};

/** What a connection asks for: sign-in identity, a refresh token, and each kind's permissions. */
export function scopesFor(kinds: readonly KindId[]): string[] {
  return [
    'openid',
    'email',
    'offline_access',
    USER_READ,
    ...kinds.flatMap((kind) => (kind in KIND_SCOPES ? KIND_SCOPES[kind as MicrosoftKind] : [])),
  ];
}

/** What connecting everything asks for. */
export const SCOPES = scopesFor(['calendar', 'email']);

/** A granted scope as its short name: Microsoft may answer `https://graph.microsoft.com/Mail.Read`. */
function shortScope(scope: string): string {
  return scope.replace(/^https:\/\/graph\.microsoft\.com\//i, '');
}

const me = z.object({
  id: z.string().regex(/^[A-Za-z0-9-]{1,255}$/),
  mail: z.string().nullish(),
  userPrincipalName: z.string().nullish(),
});

/** The authority for these settings: everyone (`common`) unless the admin named one directory. */
function authority(settings: MicrosoftSettings): string {
  return `${LOGIN}/${encodeURIComponent(settings.tenant ?? 'common')}/oauth2/v2.0`;
}

export const microsoftAuth = oauth2Auth<MicrosoftSettings>({
  authorizeUrl: (settings) => `${authority(settings)}/authorize`,
  // The same authority: an app for one organization must use its own token endpoint.
  tokenUrl: (settings) => `${authority(settings)}/token`,
  // Microsoft has no endpoint that revokes one app's token: Disconnect forgets
  // it here, and the owner removes the app in their Microsoft account.
  accessPages: [
    { label: 'a personal account', url: 'https://account.live.com/consent/Manage' },
    { label: 'a work or school account', url: 'https://myapps.microsoft.com' },
  ],
  client: (settings) => ({ id: settings.clientId, secret: settings.clientSecret }),
  scopes: scopesFor,
  extraParams: {
    // The account picker, so an owner can connect a second Microsoft account
    // instead of Microsoft reusing the one the browser is signed in to.
    prompt: 'select_account',
  },
  // A refresh asks again for what the account already allowed for this app
  // (`.default`), never more, so it works for a connection of one kind too.
  refreshParams: { scope: 'https://graph.microsoft.com/.default offline_access' },
  mapError: microsoftError,

  async identify(http) {
    const user = await http.json(`${GRAPH}/me`, {
      query: { $select: 'id,mail,userPrincipalName' },
      schema: me,
      what: 'me',
    });
    // Graph's object ID stays with the account; its address can change.
    return { subject: user.id, label: user.mail || user.userPrincipalName || user.id };
  },

  checkScopes(scopes, kinds) {
    // An organization's admin may grant less than was asked for. Reading is
    // needed: the calendar when connecting everything, else the one kind
    // asked for. Without the others, their tools answer insufficient_scope.
    const kind = kinds.includes('calendar') ? 'calendar' : kinds[0];
    if (!kind || !(kind in KIND_SCOPES)) return null;
    const granted = new Set(scopes.map(shortScope).map((s) => s.toLowerCase()));
    if (READS[kind as MicrosoftKind].some((s) => granted.has(s.toLowerCase()))) return null;
    return `${KIND_NAMES[kind as MicrosoftKind]} access was not granted. Connect again and allow it.`;
  },
});

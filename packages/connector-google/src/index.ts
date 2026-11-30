import {
  defineCalendar,
  defineConnector,
  defineConnectorPlugin,
  defineDocs,
  defineEmail,
} from '@embassys/connector-sdk';
import { googleCalendar } from './calendar.ts';
import { googleDocs } from './docs.ts';
import { gmail } from './gmail.ts';
import { googleError } from './api.ts';
import { googleAuth } from './oauth.ts';
import { googleSettings, type GoogleSettings } from './settings.ts';
import { setup } from './setup.ts';

export { googleCalendar, toBusyBlock, toCalendarEvent } from './calendar.ts';
export { documentText, driveQuery, endIndex, googleDocs, MAX_TEXT } from './docs.ts';
export { gmail, gmailQuery, plainMessage } from './gmail.ts';
export {
  googleAuth,
  SCOPES,
  CALENDAR_READ,
  CALENDAR_EVENTS,
  GMAIL_MODIFY,
  GMAIL_READ,
  GMAIL_SEND,
  DOCS,
  DRIVE_READ,
  DRIVE_FILE,
} from './oauth.ts';
export { googleSettings, type GoogleSettings } from './settings.ts';
export { googleError } from './api.ts';
export { setup as googleSetup } from './setup.ts';

/** Google, called directly over REST with the tenant's own OAuth client. */
export const google = defineConnector<GoogleSettings, typeof googleAuth>({
  id: 'google',
  displayName: 'Google',
  kinds: ['calendar', 'email', 'document'],
  settings: googleSettings,
  auth: googleAuth,
  mapError: googleError,
  capabilities: [
    ...defineCalendar(googleCalendar),
    ...defineEmail(gmail),
    ...defineDocs(googleDocs),
  ],
});

/**
 * Google as the server offers it (D109): its setup guide, its headless
 * variables (`EMBASSY_GOOGLE_CLIENT_ID`, `EMBASSY_GOOGLE_CLIENT_SECRET`,
 * `EMBASSY_GOOGLE_AUTHORIZE_URL`) and the client API's names for its services
 * (docs/compatibility.md).
 */
export const googlePlugin = defineConnectorPlugin({
  connector: google,
  setupGuide: setup,
  env: 'EMBASSY_GOOGLE_',
  clientContract: {
    services: {
      calendar: { slug: 'google_calendar', name: 'Google Calendar' },
      email: { slug: 'google_gmail', name: 'Gmail' },
      document: { slug: 'google_docs', name: 'Google Docs' },
    },
    // The SDK's contracts bring the client API's names for read_email and the rest.
  },
});

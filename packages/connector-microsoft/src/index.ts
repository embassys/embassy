import {
  defineCalendar,
  defineConnector,
  defineConnectorPlugin,
  defineEmail,
} from '@embassys/connector-sdk';
import { microsoftError } from './api.ts';
import { outlookCalendar } from './calendar.ts';
import { outlookMail } from './mail.ts';
import { microsoftAuth } from './oauth.ts';
import { microsoftSettings, type MicrosoftSettings } from './settings.ts';
import { setup } from './setup.ts';

export {
  GRAPH,
  inMailbox,
  MAILBOX_CONCURRENCY,
  microsoftError,
  pageQuery,
  pageToken,
} from './api.ts';
export { outlookCalendar, toBusyBlock, toCalendarEvent } from './calendar.ts';
export { kql, outlookMail, toEmailMessage } from './mail.ts';
export {
  CALENDARS_READ_WRITE,
  MAIL_READ,
  MAIL_READ_WRITE,
  MAIL_SEND,
  microsoftAuth,
  SCOPES,
  scopesFor,
  USER_READ,
} from './oauth.ts';
export { microsoftSettings, type MicrosoftSettings } from './settings.ts';
export { setup as microsoftSetup } from './setup.ts';

/** Outlook mail and calendar, called directly over Microsoft Graph with the tenant's own Entra app. */
export const microsoft = defineConnector<MicrosoftSettings, typeof microsoftAuth>({
  id: 'microsoft',
  displayName: 'Microsoft',
  kinds: ['calendar', 'email'],
  settings: microsoftSettings,
  auth: microsoftAuth,
  mapError: microsoftError,
  capabilities: [...defineCalendar(outlookCalendar), ...defineEmail(outlookMail)],
});

/**
 * Microsoft as the server offers it (D109): its setup guide, its headless
 * variables (`EMBASSY_MICROSOFT_CLIENT_ID`, `EMBASSY_MICROSOFT_CLIENT_SECRET`,
 * `EMBASSY_MICROSOFT_TENANT`) and the client API's names for its services
 * (docs/compatibility.md): Envoy's `microsoft_outlook` for mail, and
 * `microsoft_outlook_calendar`, which Envoy has not got, for the calendar.
 */
export const microsoftPlugin = defineConnectorPlugin({
  connector: microsoft,
  setupGuide: setup,
  env: 'EMBASSY_MICROSOFT_',
  clientContract: {
    services: {
      calendar: { slug: 'microsoft_outlook_calendar', name: 'Outlook Calendar' },
      email: { slug: 'microsoft_outlook', name: 'Outlook' },
    },
  },
});

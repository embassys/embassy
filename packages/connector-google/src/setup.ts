import type { SetupGuide } from '@embassys/connector-sdk';
import {
  CALENDAR_EVENTS,
  CALENDAR_LIST,
  CALENDAR_READ,
  DOCS,
  DRIVE_FILE,
  DRIVE_READ,
  GMAIL_READ,
  GMAIL_SEND,
} from './oauth.ts';
import { pictures } from './setup-pictures.ts';

const CONSOLE = 'https://console.cloud.google.com';
/** The APIs the connector calls, turned on together by the console's Enable APIs page. */
const APIS = [
  'calendar-json.googleapis.com',
  'gmail.googleapis.com',
  'docs.googleapis.com',
  'drive.googleapis.com',
];

/**
 * The admin's way to a Google OAuth client, as the admin page's wizard shows it.
 * Google has no API for consent screens or web clients, so those steps stay
 * in the Cloud Console; each one opens the exact page in the admin's project.
 * Keep the text in step with the screenshots in `setup-pictures/`.
 */
export const setup: SetupGuide = {
  intro: [
    'People connect their Google accounts with an OAuth client that belongs to you, in your own Google Cloud project. This takes about five minutes and is free.',
    'Do it once for the whole server. Everyone else only chooses Connect Google on their home page.',
  ],
  project: {
    label: 'Google Cloud project ID',
    pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$',
    suggestion: 'embassy-{random}',
  },
  steps: [
    {
      id: 'project',
      title: 'Create the project',
      text: [
        'On Google Cloud’s New Project page, type Embassy as the project name. Next to Project ID, choose Edit, paste the ID below, then choose Create.',
        'To use a project you already have, type its ID above instead and go on to the next step.',
      ],
      link: { label: 'Open New Project', url: `${CONSOLE}/projectcreate` },
      copy: [{ label: 'Project ID', value: '{project}' }],
      picture: pictures.project,
      problems: [
        {
          message:
            'Project ID is already in use, or The project ID you specified is already in use',
          fix: 'Choose New ID above, then paste the new ID on the New Project page.',
        },
        {
          message: 'You have reached your limit of projects, or a quota error when you create one',
          fix: 'Type the ID of a project you already have above, then do the next step.',
        },
      ],
    },
    {
      id: 'apis',
      title: 'Turn on the Calendar, Gmail, Docs and Drive APIs',
      text: [
        'Google asks you to confirm the project: check it is the one above and choose Next. It then lists the Google Calendar, Gmail, Google Docs and Google Drive APIs: choose Enable. It takes a few seconds.',
      ],
      link: {
        label: 'Open Enable APIs',
        url: `${CONSOLE}/flows/enableapi?apiid=${APIS.join(',')}&project={project}`,
      },
      picture: pictures.apis,
    },
    {
      id: 'branding',
      title: 'Name the app people will see',
      text: [
        'Choose Get started. Enter the app name, choose your email as the user support email, then choose Next.',
        'Audience: choose External. Choose Internal only if everyone who will use this server is in your own Google Workspace organization.',
        'Contact information: type your email again and press Enter, then choose Next. Agree to the policy, choose Continue, then Create.',
      ],
      link: {
        label: 'Open Google Auth Platform',
        url: `${CONSOLE}/auth/overview?project={project}`,
      },
      copy: [
        { label: 'App name', value: '{serverName}' },
        { label: 'User support and contact email', value: '{adminEmail}' },
      ],
      picture: pictures.branding,
      problems: [
        {
          message: 'Get started is not shown',
          fix: 'The app already has a name. Go on to the next step.',
        },
      ],
    },
    {
      id: 'scopes',
      title: 'Say what the app asks for',
      text: [
        'Choose Add or remove scopes. Under Manually add scopes, paste the scopes below, one per line, choose Add to table, then Update. Then choose Save at the bottom of the page.',
      ],
      link: { label: 'Open Data access', url: `${CONSOLE}/auth/scopes?project={project}` },
      copy: [
        { label: 'Read events', value: CALENDAR_READ },
        { label: 'Add, change and delete events on your own calendars', value: CALENDAR_EVENTS },
        { label: 'List your calendars', value: CALENDAR_LIST },
        { label: 'Read email', value: GMAIL_READ },
        { label: 'Send email', value: GMAIL_SEND },
        { label: 'Read and write documents', value: DOCS },
        { label: 'Find documents', value: DRIVE_READ },
        { label: 'Create documents', value: DRIVE_FILE },
      ],
      picture: pictures.scopes,
    },
    {
      id: 'client',
      title: 'Create the client',
      text: [
        'Application type: Web application. Name: Embassy.',
        'Under Authorized redirect URIs, choose Add URI and paste the address below.',
        'Choose Create. Google shows the client ID and secret: copy both into the form below. The secret is shown only now; if you lose it, add a new secret on the client’s page.',
      ],
      link: {
        label: 'Open Create client',
        url: `${CONSOLE}/auth/clients/create?project={project}`,
      },
      copy: [{ label: 'Authorized redirect URI', value: '{redirectUri}' }],
      picture: pictures.client,
      problems: [
        {
          message: 'Error 400: redirect_uri_mismatch',
          fix: 'The redirect URI on the client is not exactly the one above. Open the client, fix it and save.',
        },
        {
          message: 'Error 401: invalid_client, or The OAuth client was not found',
          fix: 'The client ID or secret below is not the one Google showed. Paste them again.',
        },
      ],
    },
    {
      id: 'links',
      title: 'Add your server’s links',
      text: [
        'Google shows people your app’s home page, privacy policy and terms when they connect. Your server has all three.',
        'Under App domain, paste the three links below. Under Authorized domains, your server’s domain should already be listed, added when you created the client; if it is not, choose Add domain and enter it. Then choose Save at the bottom of the page.',
      ],
      link: { label: 'Open Branding', url: `${CONSOLE}/auth/branding?project={project}` },
      copy: [
        { label: 'Application home page', value: '{homePage}' },
        { label: 'Application privacy policy link', value: '{privacyPolicy}' },
        { label: 'Application terms of service link', value: '{termsOfService}' },
      ],
      problems: [
        {
          message: 'Your server’s domain is not accepted under Authorized domains',
          fix: 'Google takes a domain you could own, without the www or the path. Give the server an address on your own domain under Server on the admin page, then fill in this step again.',
        },
      ],
    },
    {
      id: 'test-users',
      title: 'Add the people who will connect',
      text: [
        'Skip this step if you chose Internal.',
        'Your app stays in Testing, and in Testing Google lets only the test users you list connect. Under Test users, choose Add users. Type the Google account email of everyone who will connect, your own included, pressing Enter after each, then choose Save.',
        'Anyone else is blocked by Google, even you if you leave yourself out. To let someone connect later, add their email here. Google ends a test user’s connection after 7 days; they then choose Connect Google again.',
      ],
      link: { label: 'Open Audience', url: `${CONSOLE}/auth/audience?project={project}` },
      picture: pictures['test-users'],
      problems: [
        {
          message:
            'Access blocked: … has not completed the Google verification process (Error 403: access_denied)',
          fix: 'That Google account is not a test user. Add its email here, then connect again.',
        },
      ],
    },
  ],
  // Pasted on the guide's form; a refused client ID sends the admin back to the client step.
  fields: [
    { name: 'clientId', label: 'Client ID', step: 'client' },
    { name: 'clientSecret', label: 'Client secret' },
  ],
  noun: 'client',
  afterwards: [
    'People connect from their home page with Connect Google. Google first shows them a “Google hasn’t verified this app” screen saying the app is being tested: they choose Continue.',
    'Only the test users you added can connect. To let someone else connect, add their email under Test users on the Audience page.',
  ],
  check: { capability: 'calendar.events', input: { show_titles: true } },
  diagnose({ reason, detail = '' }) {
    if (/SERVICE_DISABLED|accessNotConfigured/.test(detail)) {
      const api = /docs\.googleapis/i.test(detail)
        ? 'Google Docs'
        : /drive/i.test(detail)
          ? 'Google Drive'
          : /gmail/i.test(detail)
            ? 'Gmail'
            : 'Google Calendar';
      return { step: 'apis', message: `The ${api} API is not on in this project yet.` };
    }
    if (/invalid_client|unauthorized_client/.test(detail))
      return {
        step: 'client',
        message:
          'Google did not accept the client ID or secret. Paste both again from the client’s page.',
      };
    if (/redirect_uri_mismatch/.test(detail))
      return {
        step: 'client',
        message: 'The redirect URI on the client does not match this server.',
      };
    if (/invalid_grant/.test(detail))
      return { message: 'Google’s sign-in expired or was already used. Connect again.' };
    if (reason === 'insufficient_scope' || reason === 'consent_incomplete')
      return {
        message:
          'Google did not grant access to the calendar. Connect again and leave the calendar box ticked.',
      };
    return null;
  },
};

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
      title: 'Create a project and turn on the Calendar, Gmail, Docs and Drive APIs',
      text: [
        'Open Cloud Shell, paste this command and press Enter. It creates the project above and turns on the Google Calendar, Gmail, Docs and Drive APIs. If Cloud Shell asks you to verify your account, choose Verify, finish Google’s check, then choose Refresh. When it asks to authorize Cloud Shell, choose Authorize.',
        'To use a project you already have, type its ID above instead and go on to the next step.',
      ],
      link: { label: 'Open Cloud Shell', url: 'https://shell.cloud.google.com/?show=terminal' },
      command:
        'gcloud projects create {project} --name="Embassy" && gcloud services enable calendar-json.googleapis.com gmail.googleapis.com docs.googleapis.com drive.googleapis.com --project={project}',
      picture: pictures.project,
      problems: [
        {
          message: 'The project ID you specified is already in use',
          fix: 'Choose New ID above and run the new command.',
        },
        {
          message: 'You have reached your limit of projects',
          fix: 'Type the ID of a project you already have above, then do the next step.',
        },
      ],
    },
    {
      id: 'api',
      title: 'Check that the Calendar API is on',
      text: ['The page should say API Enabled. If it shows an Enable button instead, choose it.'],
      link: {
        label: 'Open the Calendar API',
        url: `${CONSOLE}/apis/library/calendar-json.googleapis.com?project={project}`,
      },
      picture: pictures.api,
    },
    {
      id: 'gmail-api',
      title: 'Check that the Gmail API is on',
      text: ['The page should say API Enabled. If it shows an Enable button instead, choose it.'],
      link: {
        label: 'Open the Gmail API',
        url: `${CONSOLE}/apis/library/gmail.googleapis.com?project={project}`,
      },
    },
    {
      id: 'docs-api',
      title: 'Check that the Docs API is on',
      text: ['The page should say API Enabled. If it shows an Enable button instead, choose it.'],
      link: {
        label: 'Open the Docs API',
        url: `${CONSOLE}/apis/library/docs.googleapis.com?project={project}`,
      },
    },
    {
      id: 'drive-api',
      title: 'Check that the Drive API is on',
      text: ['The page should say API Enabled. If it shows an Enable button instead, choose it.'],
      link: {
        label: 'Open the Drive API',
        url: `${CONSOLE}/apis/library/drive.googleapis.com?project={project}`,
      },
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
        'Google publishes an app only once its Branding page links to a home page, a privacy policy and terms. Your server has all three.',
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
      id: 'publish',
      title: 'Publish the app',
      text: [
        'Skip this step if you chose Internal.',
        'Under Publishing status, choose Publish app, then Confirm. Google then says the app requires verification: you do not need to submit it. While it is in Testing, only listed test users can connect, and Google disconnects them after 7 days.',
      ],
      link: { label: 'Open Audience', url: `${CONSOLE}/auth/audience?project={project}` },
      picture: pictures.publish,
      problems: [
        {
          message: 'To publish your app, you must complete your configuration on the Branding page',
          fix: 'Do the previous step: the Branding page needs the home page, privacy policy and terms links, and their domain under Authorized domains. Then publish here.',
        },
        {
          message: 'Access blocked: … has not completed the Google verification process',
          fix: 'The app is still in Testing. Publish it here.',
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
    'People connect from their home page with Connect Google. Until you submit the app for verification, Google first shows them a “Google hasn’t verified this app” screen: they choose Advanced, then Go to {serverName}.',
    'An unverified app can be used by up to 100 Google accounts, which is plenty for a person or a small team.',
  ],
  check: { capability: 'calendar.events', input: { show_titles: true } },
  diagnose({ reason, detail = '' }) {
    if (/SERVICE_DISABLED|accessNotConfigured/.test(detail) && /docs\.googleapis/i.test(detail))
      return { step: 'docs-api', message: 'The Google Docs API is not on in this project yet.' };
    if (/SERVICE_DISABLED|accessNotConfigured/.test(detail) && /drive/i.test(detail))
      return { step: 'drive-api', message: 'The Google Drive API is not on in this project yet.' };
    if (/SERVICE_DISABLED|accessNotConfigured/.test(detail) && /gmail/i.test(detail))
      return { step: 'gmail-api', message: 'The Gmail API is not on in this project yet.' };
    if (/SERVICE_DISABLED|accessNotConfigured/.test(detail))
      return { step: 'api', message: 'The Google Calendar API is not on in this project yet.' };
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

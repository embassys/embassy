import type { SetupGuide } from '@embassys/connector-sdk';

const CONSOLE = 'https://app.todoist.com/app/settings/integrations/app-management';

/** The admin's way to a Todoist app, as the admin page's wizard shows it. */
export const setup: SetupGuide = {
  intro: [
    'People connect their Todoist tasks with an app that belongs to you, created in Todoist’s App Management Console. This takes about three minutes and is free, with any Todoist account.',
    'Do it once for the whole server; everyone else only chooses Connect Todoist. Todoist does not review apps used this way.',
  ],
  steps: [
    {
      id: 'app',
      title: 'Create the app',
      text: [
        'Choose Create a new app. App name: the name below. App service URL: your server’s home page.',
        'In the app, set the OAuth redirect URL to the address below and choose Save settings.',
        'Todoist’s rules: the name must not be mainly the word Todoist, and a description, if you write one, must say the app is not created by, affiliated with or supported by Todoist.',
      ],
      link: { label: 'Open the App Management Console', url: CONSOLE },
      copy: [
        { label: 'App name', value: '{serverName}' },
        { label: 'App service URL', value: '{homePage}' },
        { label: 'OAuth redirect URL', value: '{redirectUri}' },
      ],
      problems: [
        {
          message: 'redirect_uri_mismatch, or Todoist says the redirect URL is invalid',
          fix: 'Set the app’s OAuth redirect URL to exactly the address above and save.',
        },
      ],
    },
    {
      id: 'credentials',
      title: 'Copy the app’s credentials',
      text: ['In the app, copy the Client ID and the Client secret into the form below.'],
      link: { label: 'Open the App Management Console', url: CONSOLE },
      problems: [
        {
          message: 'invalid_client',
          fix: 'The Client ID or secret below was mistyped. Copy both again from the app’s page.',
        },
      ],
    },
  ],
  // Pasted on the guide's form; a refused value sends the admin back to its step.
  fields: [
    { name: 'clientId', label: 'Client ID', step: 'credentials' },
    { name: 'clientSecret', label: 'Client secret', step: 'credentials' },
  ],
  noun: 'app',
  afterwards: [
    'People connect from their home page with Connect Todoist, with any Todoist account.',
    'To stop it for one person, they disconnect here and remove the app in Todoist’s Integrations settings.',
  ],
  check: { capability: 'tasks.list', input: {} },
  diagnose({ reason, detail = '' }) {
    if (/invalid_client|unauthorized_client/.test(detail))
      return {
        step: 'credentials',
        message: 'Todoist did not accept the Client ID or secret. Copy both again.',
      };
    if (/redirect_uri/.test(detail))
      return { step: 'app', message: 'The app’s OAuth redirect URL does not match this server.' };
    if (reason === 'insufficient_scope' || reason === 'consent_incomplete')
      return {
        message: 'Todoist did not grant access to the tasks. Connect again and allow it.',
      };
    return null;
  },
};

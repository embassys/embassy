import type { SetupGuide } from '@embassys/connector-sdk';
import { CALENDARS_READ_WRITE, MAIL_READ, MAIL_READ_WRITE, MAIL_SEND, USER_READ } from './oauth.ts';

const ENTRA = 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps';

/**
 * The admin's way to a Microsoft Entra app, as the admin page's wizard
 * shows it. The steps are in the Microsoft Entra admin center; its pages
 * belong to the app once it exists, so the links open the list of apps.
 */
export const setup: SetupGuide = {
  intro: [
    'People connect their Outlook mail and calendar with an app that belongs to you, registered in Microsoft Entra. This takes about five minutes and is free.',
    'You need a Microsoft account with a directory (tenant): a work or school account, or a free Azure account. Do it once for the whole server; everyone else only chooses Connect Outlook.',
  ],
  steps: [
    {
      id: 'register',
      title: 'Register the app',
      text: [
        'Choose New registration. Name: the name below.',
        'Supported account types: Accounts in any organizational directory and personal Microsoft accounts.',
        'Redirect URI: choose Web, and paste the address below. Then choose Register.',
        'On the app’s Overview, copy the Application (client) ID into the form below.',
      ],
      link: { label: 'Open App registrations', url: `${ENTRA}/ApplicationsListBlade` },
      copy: [
        { label: 'Name', value: '{serverName}' },
        { label: 'Redirect URI (Web)', value: '{redirectUri}' },
      ],
      problems: [
        {
          message: 'New registration is greyed out, or you cannot register applications',
          fix: 'Your account has no directory, or its admin does not let people register apps. Sign in with a work account, ask its admin for the Application Developer role, or create a free Azure account.',
        },
        {
          message: 'AADSTS50011: The redirect URI … does not match',
          fix: 'Open the app’s Authentication page and set the Web redirect URI to exactly the address above.',
        },
      ],
    },
    {
      id: 'permissions',
      title: 'Say what the app asks for',
      text: [
        'In the app, open API permissions and choose Add a permission, Microsoft Graph, Delegated permissions.',
        'Find and tick each permission below, then choose Add permissions. User.Read is usually there already.',
        'If everyone who connects is in your own organization, you can also choose Grant admin consent for it, so nobody there is asked.',
      ],
      link: { label: 'Open App registrations', url: `${ENTRA}/ApplicationsListBlade` },
      copy: [
        { label: 'Read, add, change and delete calendar events', value: CALENDARS_READ_WRITE },
        { label: 'Read mail', value: MAIL_READ },
        { label: 'Send mail', value: MAIL_SEND },
        { label: 'Archive, delete and label mail', value: MAIL_READ_WRITE },
        { label: 'Name the account', value: USER_READ },
      ],
    },
    {
      id: 'secret',
      title: 'Create a client secret',
      text: [
        'In the app, open Certificates & secrets and choose New client secret. Describe it with this server’s name and today’s date, choose the longest expiry (24 months), and choose Add.',
        'Copy the Value column into the form below. It is shown only now. The Secret ID next to it is not the secret.',
        'Note when it expires, in the Expires column, and paste that day below too: on that day Outlook stops working for everyone here until you add a new secret and paste it on this page, and the admin page reminds you a month before.',
      ],
      link: { label: 'Open App registrations', url: `${ENTRA}/ApplicationsListBlade` },
      copy: [{ label: 'Description', value: '{serverName}' }],
      problems: [
        {
          message: 'AADSTS7000215: Invalid client secret provided',
          fix: 'The secret below is the Secret ID or was mistyped. Add a new secret and paste its Value.',
        },
        {
          message: 'AADSTS7000222: The provided client secret keys are expired',
          fix: 'Add a new secret and paste its Value below.',
        },
      ],
    },
    {
      id: 'links',
      title: 'Add your server’s links',
      text: [
        'Optional. In the app, open Branding & properties and paste the links below, then choose Save. Microsoft shows them to people when they connect.',
      ],
      link: { label: 'Open App registrations', url: `${ENTRA}/ApplicationsListBlade` },
      copy: [
        { label: 'Home page URL', value: '{homePage}' },
        { label: 'Terms of service URL', value: '{termsOfService}' },
        { label: 'Privacy statement URL', value: '{privacyPolicy}' },
      ],
    },
  ],
  // Pasted on the guide's form; a refused value sends the admin back to its step.
  fields: [
    { name: 'clientId', label: 'Application (client) ID', step: 'register' },
    { name: 'clientSecret', label: 'Client secret value', step: 'secret' },
    {
      name: 'clientSecretExpires',
      label: 'Client secret expires (YYYY-MM-DD, optional)',
      step: 'secret',
    },
    { name: 'tenant', label: 'Only one organization: its directory (tenant) ID (optional)' },
  ],
  noun: 'app',
  expires: { field: 'clientSecretExpires', what: 'client secret' },
  afterwards: [
    'People connect from their home page with Connect Outlook, with a personal, work or school Microsoft account.',
    'Microsoft shows your app as unverified. People with a personal account can still allow it. People at another organization may be told they need their admin’s approval: their admin approves the app once, or the organization lets people allow apps themselves.',
  ],
  check: { capability: 'calendar.events', input: { show_titles: true } },
  diagnose({ reason, detail = '' }) {
    if (/AADSTS7000215|AADSTS7000222|invalid_client/.test(detail))
      return {
        step: 'secret',
        message: 'Microsoft did not accept the client secret. Add a new one and paste its Value.',
      };
    if (/AADSTS700016|unauthorized_client/.test(detail))
      return {
        step: 'register',
        message: 'Microsoft does not know this Application (client) ID. Paste it again.',
      };
    if (/AADSTS50011/.test(detail))
      return {
        step: 'register',
        message: 'The app’s redirect URI does not match this server.',
      };
    if (/AADSTS50194|AADSTS700054/.test(detail))
      return {
        step: 'register',
        message:
          'The app does not take accounts like this one. Set its supported account types to any organizational directory and personal Microsoft accounts.',
      };
    if (/AADSTS90094|AADSTS65001/.test(detail))
      return {
        step: 'permissions',
        message:
          'Your organization asks its admin to approve the app first. Choose Grant admin consent on the app’s API permissions, or ask your admin.',
      };
    if (reason === 'insufficient_scope' || reason === 'consent_incomplete')
      return {
        step: 'permissions',
        message: 'Microsoft did not grant access to the calendar. Check the app’s API permissions.',
      };
    if (/mailbox_unavailable/.test(`${reason} ${detail}`))
      return {
        message:
          'This Microsoft account has no Outlook mailbox apps can reach. Check with an account that has Outlook.',
      };
    return null;
  },
};

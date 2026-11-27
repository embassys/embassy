/** The app's links, as the server builds them for the MCP server, sign-in and the handshake. */
import { expect, test } from 'vite-plus/test';
import { appLinks, onServer } from '../src/index.ts';

test("the server's own pages, where its web app serves them", () => {
  const links = appLinks('https://tenant.example');
  expect({
    home: links.home(),
    activity: links.activity(),
    account: links.account(),
    connections: links.connections(),
    setup: links.setup(),
    recover: links.recover(),
    invite: links.invite('t1'),
    request: links.request('a b'),
    sharedRequest: links.sharedRequest('q 1'),
    review: links.review('r/1'),
    sharedPermission: links.sharedPermission('p'),
    allowAssistant: links.allowAssistant('c1'),
    admin: links.admin(),
    owner: links.access('owner'),
    requester: links.access('requester'),
    login: links.login(),
    consent: links.consent(),
    resetPassword: links.resetPassword(),
    webLogin: links.webLogin(),
    mobileStart: links.mobileStart(),
  }).toEqual({
    home: 'https://tenant.example/app/home',
    activity: 'https://tenant.example/app/activity',
    account: 'https://tenant.example/app/account',
    connections: 'https://tenant.example/app/connections',
    setup: 'https://tenant.example/app/setup',
    recover: 'https://tenant.example/app/recover',
    invite: 'https://tenant.example/app/invite/t1',
    request: 'https://tenant.example/app/requests/a%20b',
    sharedRequest: 'https://tenant.example/app/shared/requests/q%201',
    review: 'https://tenant.example/app/reviews/r%2F1',
    sharedPermission: 'https://tenant.example/app/shared/permissions/p',
    allowAssistant: 'https://tenant.example/app/connections/assistants/c1/allow',
    admin: 'https://tenant.example/app/admin',
    owner: 'https://tenant.example/app/people?side=yours',
    requester: 'https://tenant.example/app/people?side=theirs',
    login: 'https://tenant.example/app/login',
    consent: 'https://tenant.example/app/consent',
    resetPassword: 'https://tenant.example/app/reset-password',
    webLogin: 'https://tenant.example/auth/login',
    mobileStart: 'https://tenant.example/auth/mobile/start',
  });
});

test('a link on the server is a path; one elsewhere stays a URL', () => {
  expect(onServer('https://tenant.example/app/login', 'https://tenant.example')).toBe('/app/login');
  expect(onServer('https://tenant.example.evil/app', 'https://tenant.example')).toBe(
    'https://tenant.example.evil/app',
  );
  expect(onServer('https://acme.example/login', 'https://tenant.example')).toBe(
    'https://acme.example/login',
  );
});

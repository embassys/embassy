/** Google against the checks every connector passes (`connectorContract`), over a fake Google. */
import { connectorContract, jsonResponse } from '@embassys/connector-sdk/testing';
import { google, type GoogleSettings } from '../src/index.ts';

const settings: GoogleSettings = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 's' };
const DOC = 'application/vnd.google-apps.document';

const events = [
  {
    id: 'e1',
    status: 'confirmed',
    summary: 'Standup',
    start: { dateTime: '2026-10-24T09:00:00Z' },
    end: { dateTime: '2026-10-24T09:15:00Z' },
    attendees: [{ email: 'B@example.com' }, { email: 'a@example.com' }],
  },
  {
    id: 'e2',
    status: 'tentative',
    summary: 'Offsite',
    start: { date: '2026-10-26' },
    end: { date: '2026-10-27' },
  },
];

const TEAM = 'team@group.calendar.google.com';
const teamEvents = [
  {
    id: 'e1',
    status: 'confirmed',
    summary: 'Planning',
    start: { dateTime: '2026-10-25T09:00:00Z' },
    end: { dateTime: '2026-10-25T10:00:00Z' },
  },
];

const b64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
const messages = ['m1', 'm2'].map((id) => ({
  id,
  snippet: `About the project, ${id}`,
  internalDate: String(Date.parse('2026-10-20T09:00:00Z')),
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'From', value: 'Ann <ann@example.com>' },
      { name: 'To', value: 'owner@example.com' },
      { name: 'Subject', value: `Project ${id}` },
    ],
    body: { data: b64(`The project, ${id}.`) },
  },
}));

const files = ['d1', 'd2'].map((id) => ({
  id,
  name: `Plan ${id}`,
  mimeType: DOC,
  modifiedTime: '2026-10-01T09:00:00.000Z',
  webViewLink: `https://docs.google.com/document/d/${id}/edit`,
}));

/** A fake Google answering by path, the same every time, so a read can be followed. */
async function fakeGoogle(input: Request | string | URL, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? 'GET';
  const path = url.pathname;
  const last = decodeURIComponent(path.split('/').pop()!);
  // Two calendars, read as one list (D242).
  if (path === '/calendar/v3/users/me/calendarList')
    return jsonResponse({
      items: [
        { id: 'team@group.calendar.google.com', summary: 'Team', backgroundColor: '#F83A22' },
        { id: 'owner@example.com', summary: 'Owner', primary: true },
      ],
    });
  if (path === '/calendar/v3/calendars/primary/events')
    return method === 'POST'
      ? jsonResponse({ ...events[0], id: 'new-1', summary: 'Dentist' })
      : jsonResponse({ timeZone: 'UTC', items: events });
  if (path.startsWith('/calendar/v3/calendars/primary/events/')) {
    const found = events.find((e) => e.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  if (path === `/calendar/v3/calendars/${encodeURIComponent(TEAM)}/events`)
    return jsonResponse({ timeZone: 'UTC', items: teamEvents });
  if (path.startsWith(`/calendar/v3/calendars/${encodeURIComponent(TEAM)}/events/`)) {
    const found = teamEvents.find((e) => e.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  if (path === '/gmail/v1/users/me/messages')
    return jsonResponse({ messages: messages.map(({ id }) => ({ id })) });
  if (path === '/gmail/v1/users/me/messages/send') return jsonResponse({ id: 'sent-1' });
  if (path.startsWith('/gmail/v1/users/me/messages/')) {
    const found = messages.find((m) => m.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  if (path === '/drive/v3/files') return jsonResponse({ files });
  if (path.startsWith('/drive/v3/files/')) {
    const found = files.find((f) => f.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  if (path === '/upload/drive/v3/files') return jsonResponse({ id: 'new-doc' });
  if (path.startsWith('/v1/documents/'))
    return jsonResponse({
      body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Text\n' } }] } }] },
    });
  return jsonResponse({ error: { code: 404 } }, 404);
}

connectorContract(google, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  capabilities: {
    'calendar.events': [
      { name: 'calendar.events with titles', input: { show_titles: true }, fetch: fakeGoogle },
      { name: 'calendar.events, busy times', input: { show_titles: false }, fetch: fakeGoogle },
    ],
    'calendar.write': {
      input: { from: '2026-10-24T09:00:00Z', to: '2026-10-24T10:00:00Z', title: 'Dentist' },
      fetch: fakeGoogle,
    },
    'email.search': { input: { query_search: 'project' }, fetch: fakeGoogle },
    'email.send': {
      input: { to: 'ann@example.com', subject: 'Hello', body: 'Hi Ann' },
      fetch: fakeGoogle,
    },
    'docs.search': { input: { query_search: 'plan' }, fetch: fakeGoogle },
    'docs.write': {
      input: { action: 'create', title: 'Notes', content: '# Notes' },
      fetch: fakeGoogle,
    },
  },
});

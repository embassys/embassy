/** Microsoft against the checks every connector passes (`connectorContract`), over a fake Graph. */
import { connectorContract, jsonResponse } from '@embassys/connector-sdk/testing';
import { microsoft, type MicrosoftSettings } from '../src/index.ts';
import { graphEvents, graphMessages } from './fixtures.ts';

const settings: MicrosoftSettings = {
  clientId: '00000000-0000-0000-0000-000000000001',
  clientSecret: 's',
};

const familyEvents = [{ ...graphEvents[0]!, id: 'f1', subject: 'Dinner' }];

/** A fake Graph answering by path, the same every time, so a read can be followed. */
async function fakeGraph(input: Request | string | URL, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace(/^\/v1\.0/, '');
  const last = decodeURIComponent(path.split('/').pop()!);
  // Two calendars, read as one list (D242).
  if (path === '/me/calendars')
    return jsonResponse({
      value: [
        { id: 'AAMk1', name: 'Family', hexColor: '#E74856', isDefaultCalendar: false },
        { id: 'AAMk0', name: 'Calendar', hexColor: '', isDefaultCalendar: true },
      ],
    });
  if (path === '/me/calendar/calendarView') return jsonResponse({ value: graphEvents });
  if (path === '/me/calendars/AAMk1/calendarView') return jsonResponse({ value: familyEvents });
  if (path === '/me/calendar/events' && method === 'POST')
    return jsonResponse({ ...graphEvents[0], id: 'new-1', subject: 'Dentist' });
  if (path.startsWith('/me/events/')) {
    const found = [...graphEvents, ...familyEvents].find((e) => e.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  if (path.startsWith('/me/mailFolders/')) return jsonResponse({ id: `folder-${last}` });
  if (path === '/me/messages') return jsonResponse({ value: graphMessages });
  if (path === '/me/sendMail') return new Response(null, { status: 202 });
  if (path.startsWith('/me/messages/')) {
    const found = graphMessages.find((m) => m.id === last);
    return found ? jsonResponse(found) : jsonResponse({}, 404);
  }
  return jsonResponse({ error: { code: 'ResourceNotFound' } }, 404);
}

connectorContract(microsoft, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  capabilities: {
    'calendar.events': [
      { name: 'calendar.events with titles', input: { show_titles: true }, fetch: fakeGraph },
      { name: 'calendar.events, busy times', input: { show_titles: false }, fetch: fakeGraph },
    ],
    'calendar.write': {
      input: { from: '2026-10-24T09:00:00Z', to: '2026-10-24T10:00:00Z', title: 'Dentist' },
      fetch: fakeGraph,
    },
    'email.search': { input: { query_search: 'project' }, fetch: fakeGraph },
    'email.send': {
      input: { to: 'ann@example.com', subject: 'Hello', body: 'Hi Ann' },
      fetch: fakeGraph,
    },
  },
});

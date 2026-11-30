/**
 * Changing and deleting Outlook events and changing Outlook messages (D261):
 * an event's update and deletion, and a message's update and `move`.
 */
import { calendarUpdateInput, emailUpdateInput } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { microsoft, type MicrosoftSettings } from '../src/index.ts';
import { graphEvents } from './fixtures.ts';

const settings: MicrosoftSettings = {
  clientId: '00000000-0000-0000-0000-000000000001',
  clientSecret: 'secret 1',
};
const update = microsoft.capabilities.find((c) => c.id === 'calendar.update')!;
const change = microsoft.capabilities.find((c) => c.id === 'email.update')!;

interface Call {
  path: string;
  method: string;
  body: unknown;
}

/** A fake Graph that records each call and answers with `answer`. */
function graph(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const call = {
      path: decodeURIComponent(url.pathname.replace(/^\/v1\.0/, '')),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const notFound = () =>
  jsonResponse({ error: { code: 'ErrorItemNotFound', message: 'Not found.' } }, 404);

const context = (fetch: ReturnType<typeof graph>['fetch']) =>
  testContext({
    settings,
    fetch,
    connector: microsoft,
    now: new Date('2026-10-23T12:00:00Z'),
  });

describe('update_calendar', () => {
  test('changes only the fields given, in UTC, on whichever calendar the event is', async () => {
    const { fetch, calls } = graph(() =>
      jsonResponse({ ...graphEvents[0], subject: 'Standup, later', location: { displayName: '' } }),
    );
    const out = await update.run(
      context(fetch),
      calendarUpdateInput.parse({
        event_id: 'e1@cal2',
        title: 'Standup, later',
        from: '2026-10-24T10:00:00+01:00',
        to: '2026-10-24T10:15:00+01:00',
        timezone: 'Europe/London',
        location: '',
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/me/events/e1' });
    expect(calls[0]!.body).toEqual({
      subject: 'Standup, later',
      location: { displayName: '' },
      start: { dateTime: '2026-10-24T09:00:00', timeZone: 'UTC' },
      end: { dateTime: '2026-10-24T09:15:00', timeZone: 'UTC' },
    });
    expect(out).toMatchObject({
      status: 'updated',
      event_id: 'e1@cal2',
      event: { id: 'e1@cal2', title: 'Standup, later' },
    });
  });

  test('deletes an event, and refuses one the account has not got', async () => {
    const { fetch, calls } = graph(() => new Response(null, { status: 204 }));
    expect(
      await update.run(context(fetch), calendarUpdateInput.parse({ event_id: 'e1', delete: true })),
    ).toEqual({ status: 'deleted', event_id: 'e1', event: null });
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/me/events/e1' });
    for (const input of [
      { event_id: 'gone', delete: true },
      { event_id: 'gone', title: 'x' },
    ]) {
      const missing = graph(notFound);
      await expect(
        update.run(context(missing.fetch), calendarUpdateInput.parse(input)),
      ).rejects.toMatchObject({ reason: 'event_not_found' });
    }
  });
});

describe('update_email', () => {
  test('is served without a setting of its own', () => {
    expect(Object.hasOwn(change, 'offered')).toBe(false);
    expect(change.toolName).toBe('update_email');
  });

  test('categorizes and marks read in one update, then moves to the archive, giving the new ids', async () => {
    const { fetch, calls } = graph((call) => {
      if (call.method === 'GET')
        return jsonResponse({
          id: call.path.split('/').pop(),
          categories: call.path.endsWith('m1') ? ['Old', 'Keep'] : null,
        });
      if (call.method === 'POST')
        return jsonResponse({ id: `moved-${call.path.split('/').at(-2)}` }, 201);
      return jsonResponse({});
    });
    const out = await change.run(
      context(fetch),
      emailUpdateInput.parse({
        message_ids: ['m1', 'm2'],
        archive: true,
        add_labels: ['Receipts', 'keep'],
        remove_labels: ['old'],
        read: true,
      }),
    );
    expect(out).toEqual({ status: 'updated', message_ids: ['moved-m1', 'moved-m2'] });
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches.find((c) => c.path === '/me/messages/m1')!.body).toEqual({
      categories: ['Keep', 'Receipts'],
      isRead: true,
    });
    expect(patches.find((c) => c.path === '/me/messages/m2')!.body).toEqual({
      categories: ['Receipts', 'keep'],
      isRead: true,
    });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { path: '/me/messages/m1/move', method: 'POST', body: { destinationId: 'archive' } },
      { path: '/me/messages/m2/move', method: 'POST', body: { destinationId: 'archive' } },
    ]);
  });

  test('moves to Deleted Items for the trash, changing nothing else', async () => {
    const { fetch, calls } = graph((call) =>
      call.method === 'GET'
        ? jsonResponse({ id: 'm1', categories: [] })
        : jsonResponse({ id: 'm1-deleted' }, 201),
    );
    expect(
      await change.run(
        context(fetch),
        emailUpdateInput.parse({ message_ids: ['m1'], trash: true }),
      ),
    ).toEqual({ status: 'updated', message_ids: ['m1-deleted'] });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[1]!.body).toEqual({ destinationId: 'deleteditems' });
  });

  test('refuses a message the account has not got before changing anything', async () => {
    const { fetch, calls } = graph((call) =>
      call.path.endsWith('m1') ? jsonResponse({ id: 'm1', categories: [] }) : notFound(),
    );
    await expect(
      change.run(
        context(fetch),
        emailUpdateInput.parse({ message_ids: ['m1', 'gone'], read: false }),
      ),
    ).rejects.toMatchObject({ reason: 'message_not_found' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

test('an ID Graph says is malformed names no message or event (D261)', async () => {
  const malformed = () =>
    jsonResponse({ error: { code: 'ErrorInvalidIdMalformed', message: 'Id is malformed.' } }, 400);
  await expect(
    change.run(
      context(graph(malformed).fetch),
      emailUpdateInput.parse({ message_ids: ['nope'], archive: true }),
    ),
  ).rejects.toMatchObject({ reason: 'message_not_found' });
  await expect(
    update.run(
      context(graph(malformed).fetch),
      calendarUpdateInput.parse({ event_id: 'nope', delete: true }),
    ),
  ).rejects.toMatchObject({ reason: 'event_not_found' });
  expect(
    await change.targets!(
      context(graph(malformed).fetch),
      emailUpdateInput.parse({ message_ids: ['nope'], archive: true }),
    ),
  ).toEqual([]);
});

/**
 * Changing and deleting Outlook events (D261): an event's update and deletion.
 */
import { calendarUpdateInput } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { microsoft, type MicrosoftSettings } from '../src/index.ts';
import { graphEvents } from './fixtures.ts';

const settings: MicrosoftSettings = {
  clientId: '00000000-0000-0000-0000-000000000001',
  clientSecret: 'secret 1',
};
const update = microsoft.capabilities.find((c) => c.id === 'calendar.update')!;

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

test('an ID Graph says is malformed names no event (D261)', async () => {
  const malformed = () =>
    jsonResponse({ error: { code: 'ErrorInvalidIdMalformed', message: 'Id is malformed.' } }, 400);
  await expect(
    update.run(
      context(graph(malformed).fetch),
      calendarUpdateInput.parse({ event_id: 'nope', delete: true }),
    ),
  ).rejects.toMatchObject({ reason: 'event_not_found' });
});

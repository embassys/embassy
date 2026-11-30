/**
 * Changing and deleting events (D261): `update_calendar` over `events.patch`
 * and `events.delete`.
 */
import { calendarUpdateInput, type Fetch } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { google, type GoogleSettings } from '../src/index.ts';

const settings: GoogleSettings = {
  clientId: 'abc.apps.googleusercontent.com',
  clientSecret: 'secret',
};
const TEAM = 'team@group.calendar.google.com';
const update = google.capabilities.find((c) => c.id === 'calendar.update')!;

type Call = { url: URL; method: string; body: unknown };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const empty = () => new Response(null, { status: 204 });
const failed = (status: number, reason: string) =>
  json({ error: { code: status, errors: [{ reason }] } }, status);

/** A fake Google: each request is answered by `answer`, and recorded. */
function fake(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const call = {
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const context = (fetch: Fetch, bindings?: Record<string, unknown>) =>
  testContext({
    connector: google,
    settings,
    fetch,
    account: { subject: '1234', label: 'owner@example.com' },
    accessToken: 'access-1',
    now: new Date('2026-11-29T12:00:00Z'),
    ...(bindings ? { bindings } : {}),
  });

const lunch = {
  id: 'e1',
  status: 'confirmed',
  summary: 'Lunch with Noor',
  location: 'Cafe',
  start: { dateTime: '2026-12-01T13:00:00Z', timeZone: 'Europe/London' },
  end: { dateTime: '2026-12-01T14:00:00Z', timeZone: 'Europe/London' },
};

const issues = (input: unknown) =>
  calendarUpdateInput.safeParse(input).error?.issues.map((i) => i.message) ?? [];

describe('update_calendar', () => {
  test('is refused before anyone is asked when it changes nothing or both changes and deletes', () => {
    expect(issues({ event_id: 'e1' })).toEqual(['change_required']);
    expect(issues({ event_id: 'e1', delete: true, title: 'x' })).toEqual(['delete_alone']);
    expect(issues({ event_id: 'e1', from: '2026-12-01T10:00:00Z' })).toEqual(['from_and_to']);
    expect(issues({ event_id: 'e1', title: 'x', timezone: 'Europe/London' })).toEqual([
      'from_and_to',
    ]);
    expect(
      issues({ event_id: 'e1', from: '2026-12-01T10:00:00Z', to: '2026-12-01T09:00:00Z' }),
    ).toEqual(['to_after_from']);
    expect(issues({ event_id: 'e1', delete: true })).toEqual([]);
    expect(issues({ event_id: 'e1', location: '' })).toEqual([]);
  });

  test('shows the owner what it does before they confirm it', () => {
    expect(update.approval.preview!({ event_id: 'e1', delete: true })).toEqual([
      { label: 'Action', value: 'Delete the event' },
      { label: 'Event', value: 'e1' },
    ]);
    expect(update.approval.preview!({ event_id: 'e1', title: 'Lunch', location: '' })).toEqual([
      { label: 'Action', value: 'Change the event' },
      { label: 'Event', value: 'e1' },
      { label: 'New title', value: 'Lunch' },
      { label: 'Where', value: 'Remove the place' },
    ]);
    expect(update.approval.rule).toEqual({ match: 'exact' });
    expect(update.bindings!.map((b) => b.name)).toEqual(['send_updates']);
  });

  test('changes only the fields given, telling nobody by default', async () => {
    const { fetch, calls } = fake(() =>
      json({
        ...lunch,
        summary: 'Late lunch',
        start: { ...lunch.start, dateTime: '2026-12-01T14:00:00Z' },
        end: { ...lunch.end, dateTime: '2026-12-01T15:00:00Z' },
      }),
    );
    const out = await update.run(
      context(fetch),
      calendarUpdateInput.parse({
        event_id: 'e1',
        title: 'Late lunch',
        from: '2026-12-01T14:00:00Z',
        to: '2026-12-01T15:00:00Z',
        timezone: 'Europe/London',
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('PATCH');
    expect(calls[0]!.url.pathname).toBe('/calendar/v3/calendars/primary/events/e1');
    expect(calls[0]!.url.searchParams.get('sendUpdates')).toBe('none');
    expect(calls[0]!.body).toEqual({
      summary: 'Late lunch',
      start: { dateTime: '2026-12-01T14:00:00Z', timeZone: 'Europe/London' },
      end: { dateTime: '2026-12-01T15:00:00Z', timeZone: 'Europe/London' },
    });
    expect(out).toMatchObject({
      status: 'updated',
      event_id: 'e1',
      event: { id: 'e1', title: 'Late lunch', location: 'Cafe' },
    });
  });

  test('changes an event on another calendar there, telling its guests when the owner chose so', async () => {
    const { fetch, calls } = fake(() => json({ ...lunch, id: 'e2', location: '' }));
    const out = await update.run(
      context(fetch, { send_updates: 'all' }),
      calendarUpdateInput.parse({ event_id: `e2@${TEAM}`, location: '' }),
    );
    expect(calls[0]!.url.pathname).toBe(
      `/calendar/v3/calendars/${encodeURIComponent(TEAM)}/events/e2`,
    );
    expect(calls[0]!.url.searchParams.get('sendUpdates')).toBe('all');
    expect(calls[0]!.body).toEqual({ location: '' });
    expect(out.event_id).toBe(`e2@${TEAM}`);
    expect((out.event as { id: string }).id).toBe(`e2@${TEAM}`);
  });

  test('deletes an event, and a second deletion of it is done already', async () => {
    const { fetch, calls } = fake(() => empty());
    expect(
      await update.run(context(fetch), calendarUpdateInput.parse({ event_id: 'e1', delete: true })),
    ).toEqual({ status: 'deleted', event_id: 'e1', event: null });
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.url.pathname).toBe('/calendar/v3/calendars/primary/events/e1');
    const again = fake(() => failed(410, 'deleted'));
    expect(
      await update.run(
        context(again.fetch),
        calendarUpdateInput.parse({ event_id: 'e1', delete: true }),
      ),
    ).toMatchObject({ status: 'deleted' });
  });

  test('refuses an event the account has not got, and one whose ID names another endpoint', async () => {
    for (const input of [
      { event_id: 'nope', delete: true },
      { event_id: 'nope', title: 'x' },
    ]) {
      const { fetch } = fake(() => failed(404, 'notFound'));
      await expect(
        update.run(context(fetch), calendarUpdateInput.parse(input)),
      ).rejects.toMatchObject({ reason: 'event_not_found' });
    }
    const { fetch, calls } = fake(() => json(lunch));
    await expect(
      update.run(context(fetch), calendarUpdateInput.parse({ event_id: '..', delete: true })),
    ).rejects.toMatchObject({ reason: 'event_not_found' });
    expect(calls).toEqual([]);
  });

  test('reads the event as it is for the owner’s preview, and changes nothing', async () => {
    const { fetch, calls } = fake(() => json(lunch));
    const records = await update.targets!(
      context(fetch),
      calendarUpdateInput.parse({ event_id: 'e1', delete: true }),
    );
    expect(records).toMatchObject([{ id: 'e1', title: 'Lunch with Noor' }]);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

test('a tool’s own inputs beside the change are not changes (D261)', () => {
  expect(issues({ event_id: 'e1', delete: true, purpose: 'Cancelled', target: 'noor' })).toEqual(
    [],
  );
  expect(issues({ event_id: 'e1', purpose: 'Nothing' })).toEqual(['change_required']);
});

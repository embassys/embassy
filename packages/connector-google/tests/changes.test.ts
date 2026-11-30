/**
 * Changing and deleting events and changing messages (D261): `update_calendar`
 * over `events.patch` and `events.delete`, and `update_email` over
 * `messages.batchModify`, `messages.trash`, `messages.untrash` and labels.
 */
import { calendarUpdateInput, emailUpdateInput, type Fetch } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { google, type GoogleSettings } from '../src/index.ts';

const settings: GoogleSettings = {
  clientId: 'abc.apps.googleusercontent.com',
  clientSecret: 'secret',
  gmailChanges: true,
};
const TEAM = 'team@group.calendar.google.com';
const update = google.capabilities.find((c) => c.id === 'calendar.update')!;
const change = google.capabilities.find((c) => c.id === 'email.update')!;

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

const changes = (input: unknown) =>
  emailUpdateInput.safeParse(input).error?.issues.map((i) => i.message) ?? [];

/** A fake Gmail with two messages, `m1` in the inbox and `m2` in the trash, and one own label. */
function gmail(extra: (call: Call) => Response | null = () => null) {
  return fake((call) => {
    const found = extra(call);
    if (found) return found;
    const path = call.url.pathname;
    if (path.endsWith('/labels') && call.method === 'GET')
      return json({
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'STARRED', name: 'STARRED', type: 'system' },
          { id: 'SPAM', name: 'SPAM', type: 'system' },
          { id: 'Label_1', name: 'Receipts', type: 'user' },
        ],
      });
    if (path.endsWith('/labels') && call.method === 'POST') return json({ id: 'Label_9' });
    if (path.endsWith('/messages/m1')) return json({ id: 'm1', labelIds: ['INBOX', 'UNREAD'] });
    if (path.endsWith('/messages/m2')) return json({ id: 'm2', labelIds: ['TRASH'] });
    if (path.endsWith('/batchModify') || path.endsWith('/trash') || path.endsWith('/untrash'))
      return empty();
    return failed(404, 'notFound');
  });
}

describe('update_email', () => {
  test('is refused before anyone is asked when it changes nothing or moves twice', () => {
    expect(changes({ message_ids: ['m1'] })).toEqual(['change_required']);
    expect(changes({ message_ids: ['m1'], archive: false })).toEqual(['change_required']);
    expect(changes({ message_ids: ['m1'], archive: true, trash: true })).toEqual(['one_move']);
    expect(
      changes({ message_ids: ['m1'], add_labels: ['Receipts'], remove_labels: ['receipts'] }),
    ).toEqual(['label_added_and_removed']);
    expect(changes({ message_ids: [] })).not.toEqual([]);
    expect(changes({ message_ids: ['m1'], read: false })).toEqual([]);
  });

  test('shows the owner what it does to how many messages', () => {
    expect(
      change.approval.preview!({ message_ids: ['m1', 'm2'], trash: true, read: true }),
    ).toEqual([
      { label: 'Action', value: 'Move to the trash' },
      { label: 'Messages', value: '2 messages' },
      { label: 'Mark', value: 'Read' },
    ]);
    expect(change.approval.rule).toEqual({ match: 'exact' });
  });

  test('archives, labels and marks read in one batchModify, making a label not there yet', async () => {
    const { fetch, calls } = gmail();
    const out = await change.run(
      context(fetch),
      emailUpdateInput.parse({
        message_ids: ['m1', 'm1'],
        archive: true,
        add_labels: ['receipts', 'Travel'],
        read: true,
      }),
    );
    expect(out).toEqual({ status: 'updated', message_ids: ['m1'] });
    const made = calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/labels'))!;
    expect(made.body).toMatchObject({ name: 'Travel' });
    const batch = calls.find((c) => c.url.pathname.endsWith('/batchModify'))!;
    expect(batch.body).toEqual({
      ids: ['m1'],
      addLabelIds: ['Label_1', 'Label_9'],
      removeLabelIds: ['INBOX', 'UNREAD'],
    });
    expect(calls.some((c) => c.url.pathname.endsWith('/trash'))).toBe(false);
  });

  test('moves to the trash after its labels, and back to the inbox out of it', async () => {
    const trashed = gmail();
    await change.run(
      context(trashed.fetch),
      emailUpdateInput.parse({ message_ids: ['m1'], trash: true, add_labels: ['STARRED'] }),
    );
    const paths = trashed.calls.filter((c) => c.method === 'POST').map((c) => c.url.pathname);
    expect(paths.at(-2)).toMatch(/batchModify$/);
    expect(paths.at(-1)).toMatch(/messages\/m1\/trash$/);

    const restored = gmail();
    await change.run(
      context(restored.fetch),
      emailUpdateInput.parse({ message_ids: ['m1', 'm2'], inbox: true }),
    );
    const posted = restored.calls.filter((c) => c.method === 'POST');
    // Only the message in the trash comes out of it; both get the inbox label.
    expect(posted.map((c) => c.url.pathname.split('/').slice(-2).join('/'))).toEqual([
      'm2/untrash',
      'messages/batchModify',
    ]);
    expect(posted[1]!.body).toEqual({
      ids: ['m1', 'm2'],
      addLabelIds: ['INBOX'],
      removeLabelIds: [],
    });
  });

  test('refuses a message the account has not got before changing anything', async () => {
    const { fetch, calls } = gmail();
    await expect(
      change.run(
        context(fetch),
        emailUpdateInput.parse({ message_ids: ['m1', 'gone'], trash: true }),
      ),
    ).rejects.toMatchObject({ reason: 'message_not_found' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const odd = gmail();
    await expect(
      change.run(context(odd.fetch), emailUpdateInput.parse({ message_ids: ['..'], trash: true })),
    ).rejects.toMatchObject({ reason: 'message_not_found' });
    expect(odd.calls).toEqual([]);
  });

  test('refuses a system label it has a change of its own for, or that is Gmail’s to set', async () => {
    const { fetch, calls } = gmail();
    await expect(
      change.run(
        context(fetch),
        emailUpdateInput.parse({ message_ids: ['m1'], add_labels: ['spam'] }),
      ),
    ).rejects.toMatchObject({ reason: 'google.label_reserved' });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  test('reads the messages’ headers for the owner’s preview, leaving out one that is gone', async () => {
    const { fetch, calls } = gmail((call) =>
      call.url.pathname.endsWith('/messages/m1')
        ? json({
            id: 'm1',
            snippet: 'Your receipt',
            payload: { headers: [{ name: 'Subject', value: 'Receipt' }] },
          })
        : null,
    );
    const records = await change.targets!(
      context(fetch),
      emailUpdateInput.parse({ message_ids: ['m1', 'gone'], archive: true }),
    );
    expect(records).toMatchObject([{ id: 'm1', subject: 'Receipt', body_text: null }]);
    expect(calls.every((c) => c.url.searchParams.get('format') === 'metadata')).toBe(true);
  });
});

test('a tool’s own inputs beside the change are not changes (D261)', () => {
  expect(issues({ event_id: 'e1', delete: true, purpose: 'Cancelled', target: 'noor' })).toEqual(
    [],
  );
  expect(issues({ event_id: 'e1', purpose: 'Nothing' })).toEqual(['change_required']);
  expect(changes({ message_ids: ['m1'], purpose: 'Nothing' })).toEqual(['change_required']);
});

test('an ID Gmail refuses as invalid names no message (D261)', async () => {
  const { fetch } = gmail((call) =>
    call.url.pathname.endsWith('/messages/bad') ? failed(400, 'invalidArgument') : null,
  );
  await expect(
    change.run(context(fetch), emailUpdateInput.parse({ message_ids: ['bad'], trash: true })),
  ).rejects.toMatchObject({ reason: 'message_not_found' });
});

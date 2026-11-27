import {
  ConnectorRegistry,
  type CalendarEvent,
  type DeviceAsker,
  type DeviceAskOptions,
} from '@embassys/connector-sdk';
import { connectorContract, testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import {
  deviceCalendar,
  deviceCalendarEvents,
  deviceCalendarWrite,
  deviceLocation,
  locationRead,
} from '../src/index.ts';

const NOW = new Date('2026-10-23T12:00:00Z');

/** A phone that answers each ask with `answer(question)`, and remembers what it was asked. */
function phone(answer: (question: Record<string, unknown>) => Record<string, unknown> | null) {
  const asks: { question: Record<string, unknown>; options: DeviceAskOptions | undefined }[] = [];
  const replies = new Map<
    string,
    { question: Record<string, unknown>; answer: Record<string, unknown> }
  >();
  const device: DeviceAsker = {
    async ask(question, options) {
      asks.push({ question, options });
      if (options?.follow) {
        const earlier = replies.get(options.follow);
        return earlier ? { ...earlier, handle: options.follow } : null;
      }
      const given = answer(question);
      if (!given) return null;
      const handle = `ask${asks.length}`;
      replies.set(handle, { question, answer: given });
      return { question, answer: given, handle };
    },
  };
  return { device, asks };
}

const event = (id: string, start: string): CalendarEvent => ({
  id,
  title: `Event ${id}`,
  time: {
    kind: 'timed',
    start,
    end: new Date(new Date(start).getTime() + 3_600_000).toISOString(),
    timezone: 'UTC',
  },
  status: 'confirmed',
  description: null,
  location: null,
  attendees: [],
  meeting_url: null,
});

const here = { latitude: 52.37, longitude: 4.89, accuracy_m: 12, captured_at: NOW.toISOString() };
const events = [event('e1', '2026-10-24T09:00:00.000Z'), event('e2', '2026-10-25T09:00:00.000Z')];

connectorContract(deviceLocation, {
  settings: {},
  now: NOW,
  capabilities: { 'location.read': { input: {}, device: phone(() => here).device } },
});

connectorContract(deviceCalendar, {
  settings: {},
  now: NOW,
  capabilities: {
    'calendar.events': [
      {
        name: 'calendar.events with titles',
        input: { show_titles: true },
        device: phone(() => ({ records: events })).device,
      },
      {
        name: 'calendar.events, busy times',
        input: { show_titles: false },
        device: phone(() => ({
          records: events.map(({ id, time, status }) => ({ id, time, status })),
        })).device,
      },
    ],
    'calendar.write': {
      input: { from: '2026-10-24T09:00:00Z', to: '2026-10-24T10:00:00Z', title: 'Dentist' },
      device: phone(() => ({ event_id: 'new-1', status: 'created' })).device,
    },
  },
});

describe('device connectors', () => {
  test('register beside each other, sharing the calendar tools', () => {
    const registry = new ConnectorRegistry().add(deviceLocation, {}).add(deviceCalendar, {});
    expect([...registry.capabilities().keys()]).toEqual([
      'location.read',
      'calendar.events',
      'calendar.write',
    ]);
    expect(registry.kind('location')?.parts).toEqual({
      latitude: ['latitude'],
      longitude: ['longitude'],
      accuracy_m: ['accuracy_m'],
      captured_at: ['captured_at'],
    });
  });

  test('a location is asked once, with nothing to ask, and checked', async () => {
    const { device, asks } = phone(() => here);
    const context = testContext({ settings: {}, device, now: NOW });
    expect(await locationRead.run(context, {})).toEqual(here);
    expect(asks).toEqual([{ question: {}, options: undefined }]);
    const wrong = testContext({ settings: {}, device: phone(() => ({ latitude: 'x' })).device });
    await expect(locationRead.run(wrong, {})).rejects.toMatchObject({ reason: 'invalid_response' });
    const late = testContext({ settings: {}, device: phone(() => null).device });
    await expect(locationRead.run(late, {})).rejects.toMatchObject({
      reason: 'temporarily_unavailable',
    });
  });

  test('a calendar read pages through one answer, asking the device once', async () => {
    const { device, asks } = phone(() => ({ records: events }));
    const context = testContext({ settings: {}, device, now: NOW });
    const input = deviceCalendarEvents.input.parse({ show_titles: true, page_size: 1 });
    const first = await deviceCalendarEvents.run(context, input);
    expect(first.events.map((e) => e.id)).toEqual(['e1']);
    expect(first.next_cursor).toBe('ask1.1');
    expect(asks[0]!.question).toMatchObject({
      kind: 'read',
      window: { start: NOW.toISOString(), end: '2026-11-22T12:00:00.000Z' },
      fields: [
        'id',
        'title',
        'time',
        'status',
        'description',
        'location',
        'attendees',
        'meeting_url',
      ],
    });
    const second = await deviceCalendarEvents.run(context, {
      ...input,
      cursor: first.next_cursor!,
    });
    expect(second.events.map((e) => e.id)).toEqual(['e2']);
    expect(second.next_cursor).toBeNull();
    expect(asks[1]!.options).toEqual({ follow: 'ask1' });
    // A cursor of another read, or not a cursor at all, is refused.
    await expect(
      deviceCalendarEvents.run(context, { ...input, show_titles: false, cursor: 'ask1.1' }),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    await expect(
      deviceCalendarEvents.run(context, { ...input, cursor: 'not a cursor' }),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
  });

  test('an event the phone says the calendar of keeps it, an odd colour included', async () => {
    const named = [
      { ...events[0]!, calendar: { id: 'cal-1', name: 'Family', color: '#2f6fb0' } },
      { ...events[1]!, calendar: { id: 'cal-2', name: 'Work', color: 'blue' } },
    ];
    const context = testContext({
      settings: {},
      device: phone(() => ({ records: named })).device,
      now: NOW,
    });
    const read = await deviceCalendarEvents.run(
      context,
      deviceCalendarEvents.input.parse({ show_titles: true }),
    );
    expect(read.events.map((e) => (e as CalendarEvent).calendar)).toEqual([
      { id: 'cal-1', name: 'Family', color: '#2f6fb0' },
      { id: 'cal-2', name: 'Work', color: 'blue' },
    ]);
  });

  test("the device's refusals reach the apps with the codes they know", async () => {
    for (const code of [
      'calendar_not_allowed',
      'calendar_not_chosen',
      'calendar_unavailable',
      'calendar_declined',
    ]) {
      const context = testContext({ settings: {}, device: phone(() => ({ error: code })).device });
      await expect(
        deviceCalendarEvents.run(context, deviceCalendarEvents.input.parse({ show_titles: true })),
      ).rejects.toMatchObject({ reason: code, refused: true });
    }
    const silent = testContext({ settings: {}, device: phone(() => null).device });
    await expect(
      deviceCalendarEvents.run(silent, deviceCalendarEvents.input.parse({ show_titles: true })),
    ).rejects.toMatchObject({ reason: 'calendar_unavailable' });
  });

  test('a new event is asked for once, withdrawn if late, and returned as written', async () => {
    const { device, asks } = phone(() => ({ event_id: 'new-1', status: 'created' }));
    const context = testContext({ settings: {}, device, now: NOW });
    const input = deviceCalendarWrite.input.parse({
      from: '2026-10-24T11:00:00+02:00',
      to: '2026-10-24T12:00:00+02:00',
      title: 'Dentist',
      timezone: 'Europe/Amsterdam',
    });
    const written = await deviceCalendarWrite.run(context, input);
    expect(written).toMatchObject({
      status: 'created',
      event_id: 'new-1',
      event: { time: { start: '2026-10-24T09:00:00.000Z', timezone: 'Europe/Amsterdam' } },
    });
    expect(asks[0]!.options).toEqual({ withdrawIfLate: true });
    expect(asks[0]!.question).toMatchObject({ kind: 'create', window: null });
    await expect(
      deviceCalendarWrite.run(context, { ...input, to: input.from }),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    const late = testContext({ settings: {}, device: phone(() => null).device });
    await expect(deviceCalendarWrite.run(late, input)).rejects.toMatchObject({
      reason: 'calendar_unavailable',
    });
  });
});

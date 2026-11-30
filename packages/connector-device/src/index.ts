/**
 * The owner's own devices as accounts (the catalog's `connect: device`): an
 * install of the phone app that the owner connected and named on it. There is
 * no provider and no token; each run asks that one device through
 * `RunContext.device`, and only the device the permission is bound to answers.
 */
import {
  busyBlock,
  calendarEvent,
  clampRange,
  calendarEventsTool,
  calendarWriteTool,
  ConnectorError,
  declaredRefusal,
  defineCapability,
  defineConnector,
  defineConnectorPlugin,
  locationReading,
  window,
  type CalendarEvent,
  type DeviceConnectorAuth,
  type DeviceRunContext,
} from '@embassys/connector-sdk';
import * as z from 'zod';

/** Nothing for an admin to set: devices are connected by their owners, on the device. */
const settings = z.object({});
type Settings = z.infer<typeof settings>;

/** `location.read`: where the device is now, measured once for this read. */
export const locationRead = defineCapability({
  id: 'location.read',
  toolName: 'read_location',
  kind: 'location',
  effect: 'read',
  title: 'See where someone is',
  label: 'See location',
  description:
    'Read where the person is now, as reported once by the device they chose to answer: latitude, ' +
    'longitude, accuracy in metres and when it was measured. Each call without request_id takes a ' +
    "new reading: make one only when the user asks for the person's current location. When the " +
    'device has not answered yet the call returns waiting with a request_id; following it returns ' +
    'that reading and never takes a new one.',
  input: z.object({}),
  output: locationReading,
  approval: {
    rule: { match: 'exact' },
    asks: 'wants to see where you are',
    purpose: 'See where you are now',
    // A location permission names the one device that answers it.
    oneAccount: {
      refusal: declaredRefusal('one_location_device'),
      message: 'choose one of your location devices to answer this',
    },
    // Where someone is, for a week at most: they decide again to keep sharing it.
    maxDays: 7,
  },
  // Nobody is there to answer for a stranger.
  shareable: false,
  skill: {
    order: 50,
    use: '(only when the user asks where the person is now: each call without `request_id` takes a new reading)',
    does: 'location',
    about: 'whereabouts',
  },
  async run(context: DeviceRunContext<Settings>) {
    const reply = await context.device.ask({});
    if (!reply) throw new ConnectorError('temporarily_unavailable', 'the device did not answer');
    const answer = locationReading.safeParse(reply.answer);
    if (!answer.success) throw new ConnectorError('invalid_response', 'not a location');
    return answer.data;
  },
});

/** The event fields a read asks the device calendar for. */
export const CALENDAR_FIELDS = [
  'id',
  'title',
  'time',
  'status',
  'description',
  'location',
  'attendees',
  'meeting_url',
] as const;
/** A busy time's: its time decides whether it is in the window. */
const BUSY_FIELDS = ['id', 'time', 'status'];

/** What a read asks the device, in the shape the phone apps answer. */
const askedRead = z.object({
  kind: z.literal('read'),
  window: z.object({ start: z.string(), end: z.string() }),
  fields: z.array(z.string()),
});

/**
 * Why a device's calendar could not answer, as it reports it; the apps know
 * these codes as they are (docs/compatibility.md).
 */
export const CALENDAR_REFUSALS = {
  /** The device did not answer for its calendar in time. */
  calendar_unavailable: declaredRefusal('calendar_unavailable'),
  /** The owner has not let the app on the device read or add to its calendars. */
  calendar_not_allowed: declaredRefusal('calendar_not_allowed'),
  /** The owner has not chosen on the device which calendars to share. */
  calendar_not_chosen: declaredRefusal('calendar_not_chosen'),
  /** The owner saw the events on the device and declined to share them. */
  calendar_declined: declaredRefusal('calendar_declined'),
} as const;
const refusal = z.object({
  error: z.enum([
    'calendar_not_allowed',
    'calendar_not_chosen',
    'calendar_unavailable',
    'calendar_declined',
  ]),
});
/** The calendar did not answer in time. */
const unavailable = () =>
  new ConnectorError('refused', { code: CALENDAR_REFUSALS.calendar_unavailable });

/** A next page of one device answer: the ask's handle and where the page starts. */
function pageOf(cursor: string): { handle: string; offset: number } {
  const match = /^([A-Za-z0-9_-]+)\.(\d{1,6})$/.exec(cursor);
  if (!match) throw new ConnectorError('invalid_input', 'not a cursor of this read');
  return { handle: match[1]!, offset: Number(match[2]) };
}

function refused(answer: Record<string, unknown>): void {
  const failed = refusal.safeParse(answer);
  if (failed.success)
    throw new ConnectorError('refused', { code: CALENDAR_REFUSALS[failed.data.error] });
}

/**
 * `calendar.events` from the calendars the owner chose on the device. One
 * ask answers every page: a next page reads the same answer again by its
 * handle, so the device is asked once per read.
 */
export const deviceCalendarEvents = defineCapability({
  ...calendarEventsTool,
  // The phone shows its owner the events before it answers (D54).
  ownerChecks: true,
  async run(context: DeviceRunContext<Settings>, input) {
    const page = input.cursor ? pageOf(input.cursor) : null;
    const asked = window(input, context.now());
    // Kept to the owner's window by when each event happens (D249): the
    // device is asked only for the part inside it, and not at all when none is.
    const range = clampRange(asked, context.window);
    if (!range)
      return {
        from: asked.from.toISOString(),
        to: asked.to.toISOString(),
        events: [],
        next_cursor: null,
      };
    const fields = input.show_titles ? [...CALENDAR_FIELDS] : BUSY_FIELDS;
    const reply = await context.device.ask(
      {
        kind: 'read',
        window: { start: range.from.toISOString(), end: range.to.toISOString() },
        fields,
        event: null,
      },
      page ? { follow: page.handle } : undefined,
    );
    if (!reply) throw unavailable();
    refused(reply.answer);
    // A followed ask answers the read first asked; it must be this one.
    const answered = askedRead.safeParse(reply.question);
    if (
      !answered.success ||
      answered.data.fields.join() !== fields.join() ||
      ((input.from || context.window?.from) &&
        answered.data.window.start !== range.from.toISOString()) ||
      ((input.from || input.to || context.window?.from || context.window?.to) &&
        answered.data.window.end !== range.to.toISOString())
    )
      throw new ConnectorError('invalid_input', 'request_id names a read of another range');
    const records = z
      .object({ records: z.array(input.show_titles ? calendarEvent : busyBlock) })
      .safeParse(reply.answer);
    if (!records.success) throw new ConnectorError('invalid_response', 'not calendar events');
    const offset = page?.offset ?? 0;
    const end = offset + input.page_size;
    return {
      from: answered.data.window.start,
      to: answered.data.window.end,
      events: records.data.records.slice(offset, end),
      next_cursor: end < records.data.records.length ? `${reply.handle}.${end}` : null,
    };
  },
});

/**
 * `calendar.write` to the calendar the owner chose on the device for new
 * events. A device that does not answer in time fails the write, and its ask
 * is withdrawn so it cannot add the event afterwards.
 */
export const deviceCalendarWrite = defineCapability({
  ...calendarWriteTool,
  async run(context: DeviceRunContext<Settings>, input) {
    if (new Date(input.to) <= new Date(input.from))
      throw new ConnectorError('invalid_input', 'to must be after from');
    const reply = await context.device.ask(
      {
        kind: 'create',
        window: null,
        fields: ['event_id', 'status'],
        event: {
          title: input.title,
          start: input.from,
          end: input.to,
          timezone: input.timezone,
          ...(input.description ? { description: input.description } : {}),
        },
      },
      { withdrawIfLate: true },
    );
    if (!reply) throw unavailable();
    refused(reply.answer);
    const created = z.object({ event_id: z.string().min(1) }).safeParse(reply.answer);
    if (!created.success) throw new ConnectorError('invalid_response', 'no event id');
    const event: CalendarEvent = {
      id: created.data.event_id,
      title: input.title,
      time: {
        kind: 'timed',
        start: new Date(input.from).toISOString(),
        end: new Date(input.to).toISOString(),
        timezone: input.timezone,
      },
      status: 'confirmed',
      description: input.description ?? null,
      location: null,
      attendees: [],
      meeting_url: null,
    };
    return { status: 'created' as const, event_id: event.id, event };
  },
});

/**
 * Connected and named on the device, and answered there when its owner opens
 * it, perhaps after the call; the phone shows its owner a read to check first.
 */
const deviceAuth: DeviceConnectorAuth = { type: 'device', answersAtOnce: false, canHold: true };

/**
 * A phone that reports where it is, one account per install; the client API
 * calls the service `envoy_location` (docs/compatibility.md).
 */
export const deviceLocation = defineConnector<Settings, DeviceConnectorAuth>({
  id: 'device-location',
  displayName: 'Your location',
  kinds: ['location'],
  settings,
  auth: deviceAuth,
  capabilities: [locationRead],
});

/**
 * The calendars on the owner's iPhone or iPad, one account per install
 * (`envoy_calendar` in the client API): reads and new events serve the same
 * tools as a Google calendar.
 */
export const deviceCalendar = defineConnector<Settings, DeviceConnectorAuth>({
  id: 'device-calendar',
  displayName: 'Device calendar',
  kinds: ['calendar'],
  settings,
  auth: deviceAuth,
  capabilities: [deviceCalendarEvents, deviceCalendarWrite],
});

/**
 * The owner's phone as the server offers it (D109): nothing for an admin to
 * set up, so no guide or variables. `envoy_location` is the slug the Embassys
 * apps know it by (docs/compatibility.md).
 */
export const deviceLocationPlugin = defineConnectorPlugin({
  connector: deviceLocation,
  clientContract: {
    services: { location: { slug: 'envoy_location', name: 'Your location' } },
    capabilities: {
      'location.read': { template: { ref: 'location.read@1', name: 'Read your location' } },
    },
  },
});

/**
 * The owner's device calendar as the server offers it, under the slug the
 * Embassys apps know it by, `envoy_calendar` (docs/compatibility.md).
 */
export const deviceCalendarPlugin = defineConnectorPlugin({
  connector: deviceCalendar,
  clientContract: {
    services: { calendar: { slug: 'envoy_calendar', name: 'Device calendar' } },
  },
});

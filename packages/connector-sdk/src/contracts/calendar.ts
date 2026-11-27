/**
 * The calendar tools every calendar connector serves: `read_calendar`
 * (`calendar.events`) and `write_calendar` (`calendar.write`), with the same
 * inputs, outputs, paging and approval whichever account answers, so a
 * device calendar serves the Google Calendar contracts, and the owner's
 * choices a provider's calendar takes (`CALENDARS`, `SEND_UPDATES`). A
 * connector adds its own `run`, and its `keep` and `bindings` when it has them.
 */
import * as z from 'zod';
import { choiceBinding, listBinding } from '../bindings.ts';
import type { CapabilityContract } from '../connector.ts';
import { ConnectorError, declaredRefusal } from '../errors.ts';
import { busyBlock, calendarEvent, type EventTime } from '../kinds.ts';
import type { ClientCapabilityNames } from '../plugin.ts';
import { cursorInput } from '../util.ts';
import type { Bounds, WindowRule } from '../windows.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** One call reads at most this many days. */
export const MAX_WINDOW_DAYS = 30;

export const eventsInput = z.object({
  from: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('Start of the range, an ISO 8601 date-time with an offset. Leave it out for now.'),
  to: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      `End of the range. Leave it out for ${MAX_WINDOW_DAYS} days after from. One call returns at most ${MAX_WINDOW_DAYS} days, starting at from.`,
    ),
  show_titles: z
    .boolean()
    .describe(
      "true asks for each event's title and details; false asks only for the times they are busy.",
    ),
  page_size: z
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe('How many records to return in this page.'),
  cursor: cursorInput(8192),
});

export const eventsOutput = z.object({
  from: z.string(),
  to: z.string(),
  events: z.array(z.union([calendarEvent, busyBlock])),
  next_cursor: z.string().nullable(),
});

/** Resolves the requested range against now and the 30-day limit. */
export function window(
  input: { from?: string | undefined; to?: string | undefined },
  now: Date,
): { from: Date; to: Date } {
  const from = input.from ? new Date(input.from) : now;
  const to = input.to ? new Date(input.to) : new Date(from.getTime() + MAX_WINDOW_DAYS * DAY_MS);
  if (to <= from) throw new ConnectorError('invalid_input', 'to must be after from');
  // A longer range is read from its start for 30 days, not refused.
  const last = new Date(from.getTime() + MAX_WINDOW_DAYS * DAY_MS);
  return { from, to: to > last ? last : to };
}

function instantOf(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * A calendar read keeps to the owner's window by when each event happens
 * (D249); the time it names itself is its `from` and `to`, when given.
 */
export const calendarWindow: WindowRule = {
  field: 'start',
  bounds(input): Bounds | null {
    const from = instantOf(input.from);
    const to = instantOf(input.to);
    return from || to ? { from, to } : null;
  },
};

/** Whether `zone` is an IANA time zone this runtime knows. */
export function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const writeInput = z.object({
  from: z.iso
    .datetime({ offset: true })
    .describe('When the event starts: an ISO 8601 date-time with an offset.'),
  to: z.iso
    .datetime({ offset: true })
    .describe('When the event ends: an ISO 8601 date-time with an offset.'),
  title: z.string().trim().min(1).max(1024).default('Busy').describe("The event's title."),
  description: z.string().max(8000).optional().describe('Notes shown on the event.'),
  timezone: z
    .string()
    .max(64)
    .refine(knownZone, 'an IANA time zone, for example Europe/London')
    .default('UTC')
    .describe('IANA time zone of the event, for example Europe/London.'),
});

export const writeOutput = z.object({
  status: z.literal('created'),
  /** The receipt field the client API names. */
  event_id: z.string(),
  event: calendarEvent,
});

/** `read_calendar`, as every calendar connector serves it. */
export const calendarEventsTool: CapabilityContract<typeof eventsInput, typeof eventsOutput> = {
  id: 'calendar.events',
  toolName: 'read_calendar',
  kind: 'calendar',
  effect: 'read',
  title: 'Read calendar',
  description:
    `Lists events on the owner's calendar between from and to, at most ${MAX_WINDOW_DAYS} days per call, ` +
    'with recurring events expanded and ordered by start time. ' +
    'show_titles false asks only for the times they are busy; true asks for titles and details. ' +
    'With several connected accounts it reads all of them and names the account of each event. ' +
    "The owner may limit an account's reads to a time window: a range left out keeps to it, " +
    'and a from or to outside it asks the owner.',
  input: eventsInput,
  output: eventsOutput,
  window: calendarWindow,
  list: {
    records: 'events',
    orderBy: (event) => {
      const time = event.time as EventTime;
      return time.kind === 'timed' ? time.start : time.start_date;
    },
    cursor: { input: 'cursor', output: 'next_cursor' },
    pageSize: 'page_size',
    // A busy block shows only the busy fields; its ID is kept for the follow alone (D39).
    hidden: (input) => (input.show_titles === true ? [] : ['id']),
  },
  approval: {
    rule: {
      match: 'window',
      from: 'from',
      to: 'to',
      maxDays: MAX_WINDOW_DAYS,
      titles: 'show_titles',
    },
    asks: 'wants to see your calendar events',
    purpose: 'See your calendar events',
  },
  skill: {
    order: 30,
    use: '(`from`, `to`, either may be null, and `show_titles` -- false for busy blocks only)',
    does: 'calendar',
    untrusted: 'calendar descriptions',
  },
};

/** `write_calendar`, as every calendar connector serves it. */
export const calendarWriteTool: CapabilityContract<typeof writeInput, typeof writeOutput> = {
  id: 'calendar.write',
  toolName: 'write_calendar',
  kind: 'calendar',
  effect: 'write',
  title: 'Add a calendar event',
  description:
    "Adds an event to the owner's calendar from from to to (ISO 8601 date-times with an offset). " +
    "title defaults to 'Busy'. Nobody is invited. Returns the added event.",
  skill: { order: 40, use: '(`from`, `to`, optional `title`)', does: 'add calendar events' },
  input: writeInput,
  output: writeOutput,
  approval: {
    rule: { match: 'event_window', from: 'from', to: 'to' },
    asks: 'wants to add events to your calendar',
    purpose: 'Add events to your calendar',
    preview: (input) => {
      const text = (key: string) => (typeof input[key] === 'string' ? input[key] : '');
      return [
        { label: 'Title', value: text('title') || 'Busy' },
        { label: 'From', value: text('from') },
        { label: 'To', value: text('to') },
        { label: 'Time zone', value: text('timezone') || 'UTC' },
        ...(text('description') ? [{ label: 'Description', value: text('description') }] : []),
      ];
    },
  },
  view: { kind: () => 'calendar.create_event' },
};

/**
 * Which calendar an added event goes on, chosen on approving for each
 * account: the client API's `calendars` binding (`contracts/catalog`). A read
 * covers every calendar of the account and takes none (D242).
 */
export const CALENDARS = listBinding({
  name: 'calendars',
  max: 1,
  default: ['primary'],
  invalid: declaredRefusal('calendar_invalid'),
});

/** Whether the provider emails the guests of an added event: the client API's `send_updates` binding. */
export const SEND_UPDATES = choiceBinding({
  name: 'send_updates',
  choices: ['none', 'all'],
  default: 'none',
});

/**
 * The client API's names for the calendar contracts (`calendar.read@1` and
 * `calendar.write@1`), for every connector that serves them: a read's
 * range goes to the apps as `window` (D109).
 */
export const calendarClientNames: Record<string, ClientCapabilityNames> = {
  'calendar.events': {
    template: { ref: 'calendar.read@1', name: 'Read calendar' },
    window: { from: 'from', to: 'to' },
  },
  'calendar.write': { template: { ref: 'calendar.write@1', name: 'Add calendar events' } },
};

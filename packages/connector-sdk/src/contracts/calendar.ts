/**
 * The calendar tools every calendar connector serves: `read_calendar`
 * (`calendar.events`), `write_calendar` (`calendar.write`) and
 * `update_calendar` (`calendar.update`, D261), with the same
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
  calendar: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe(
      "Which calendar of the account to add the event to, on the user's own accounts when an " +
        'account has several: one of the calendar ids or names listed when asked. Leave it out ' +
        "otherwise, or on someone else's calendar.",
    ),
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
  label: 'See busy times',
  detail: { input: 'show_titles', label: 'Read event details' },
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
  label: 'Create events',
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
        ...(text('calendar') ? [{ label: 'Calendar', value: text('calendar') }] : []),
        ...(text('description') ? [{ label: 'Description', value: text('description') }] : []),
      ];
    },
  },
  view: { kind: () => 'calendar.create_event' },
};

export const updateInput = z
  .object({
    event_id: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .describe("The event's id, from read_calendar or write_calendar."),
    delete: z
      .boolean()
      .optional()
      .describe('true deletes the event. Give no other change with it.'),
    title: z.string().trim().min(1).max(1024).optional().describe('A new title.'),
    from: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('A new start: an ISO 8601 date-time with an offset. Give to with it.'),
    to: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('A new end: an ISO 8601 date-time with an offset. Give from with it.'),
    timezone: z
      .string()
      .max(64)
      .refine(knownZone, 'an IANA time zone, for example Europe/London')
      .optional()
      .describe('IANA time zone of the new from and to, for example Europe/London.'),
    location: z
      .string()
      .max(1024)
      .optional()
      .describe('A new place, in place of the old one; an empty string removes it.'),
    description: z
      .string()
      .max(8000)
      .optional()
      .describe('New notes, in place of the old ones; an empty string removes them.'),
  })
  .superRefine((input, ctx) => {
    // Refused before anyone is asked to approve it.
    const refuse = (message: string) => ctx.addIssue({ code: 'custom', message });
    // The changes by name: a tool's own inputs (`target`, `purpose`) sit beside them.
    const changing = [
      input.title,
      input.from,
      input.to,
      input.timezone,
      input.location,
      input.description,
    ].some((value) => value !== undefined);
    if (input.delete === true && changing) refuse('delete_alone');
    if (input.delete !== true && !changing) refuse('change_required');
    if ((input.from === undefined) !== (input.to === undefined)) refuse('from_and_to');
    if (input.timezone !== undefined && input.from === undefined) refuse('from_and_to');
    if (input.from && input.to && new Date(input.to) <= new Date(input.from))
      refuse('to_after_from');
  });

export const updateOutput = z.object({
  status: z.enum(['updated', 'deleted']),
  /** The receipt field the client API names. */
  event_id: z.string(),
  /** The event as it now is; null once deleted. */
  event: calendarEvent.nullable(),
});

/** A change to an event, as a provider applies it: each field given replaces the event's own. */
export type EventChanges = Omit<z.output<typeof updateInput>, 'event_id' | 'delete'>;

/**
 * What the owner sees before confirming a change: what it does and each new
 * value, from the inputs alone (D240). The event itself, as it is now, is
 * the owner's preview of the request, read from their account (D261).
 */
export function calendarUpdatePreview(input: Record<string, unknown>) {
  const text = (key: string) => (typeof input[key] === 'string' ? input[key] : '');
  const given = (key: string) => typeof input[key] === 'string';
  if (input.delete === true)
    return [
      { label: 'Action', value: 'Delete the event' },
      { label: 'Event', value: text('event_id') },
    ];
  return [
    { label: 'Action', value: 'Change the event' },
    { label: 'Event', value: text('event_id') },
    ...(text('title') ? [{ label: 'New title', value: text('title') }] : []),
    ...(text('from') ? [{ label: 'From', value: text('from') }] : []),
    ...(text('to') ? [{ label: 'To', value: text('to') }] : []),
    ...(text('timezone') ? [{ label: 'Time zone', value: text('timezone') }] : []),
    ...(given('location')
      ? [{ label: 'Where', value: text('location') || 'Remove the place' }]
      : []),
    ...(given('description')
      ? [{ label: 'Description', value: text('description') || 'Remove the notes' }]
      : []),
  ];
}

/** `update_calendar`, as every calendar connector that changes events serves it (D261). */
export const calendarUpdateTool: CapabilityContract<typeof updateInput, typeof updateOutput> = {
  id: 'calendar.update',
  toolName: 'update_calendar',
  kind: 'calendar',
  effect: 'write',
  title: 'Change or delete a calendar event',
  label: 'Change or delete events',
  description:
    "Changes or deletes one event on the owner's calendar, named by event_id from read_calendar or " +
    'write_calendar: a new title, from and to (together, ISO 8601 date-times with an offset) with ' +
    'their timezone, location or description (an empty string removes them), or delete true to ' +
    'delete it. Fields left out stay as they are. Returns the event as it now is, or null once deleted.',
  skill: {
    order: 45,
    use: '(`event_id` from `read_calendar`, and what changes, or `delete: true`)',
    does: 'change or delete events',
  },
  input: updateInput,
  output: updateOutput,
  approval: {
    rule: { match: 'exact' },
    asks: 'wants to change or delete an event in your calendar',
    purpose: 'Change or delete an event in your calendar',
    preview: calendarUpdatePreview,
  },
  view: {
    kind: (input) => (input.delete === true ? 'calendar.delete_event' : 'calendar.update_event'),
    written: (_input, receipt) => ({
      ...((receipt.event as Record<string, unknown> | null) ?? {}),
      id: receipt.event_id,
    }),
  },
};

/** An event a change names that the account has not got. */
export const EVENT_NOT_FOUND = declaredRefusal('event_not_found');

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
  'calendar.update': {
    template: { ref: 'calendar.update@1', name: 'Change or delete calendar events' },
  },
};

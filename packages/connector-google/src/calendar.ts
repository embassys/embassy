/**
 * `calendar.events`, `calendar.write` and `calendar.update` over Google
 * Calendar API v3 `calendarList.list`, `events.list`, `events.get`,
 * `events.insert`, `events.patch` and `events.delete`, as a
 * `CalendarProvider`: the tools themselves are built by `defineCalendar` in
 * `@embassys/connector-sdk`.
 */
import {
  CALENDARS,
  ConnectorError,
  EVENT_NOT_FOUND,
  eventIdOn,
  eventIdParts,
  MAX_CALENDARS,
  mergedPage,
  SEND_UPDATES,
  type BusyBlock,
  type CalendarEvent,
  type CalendarProvider,
  type EventCalendar,
  type EventTime,
  type RunContext,
  type WriteDestination,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import type { GoogleSettings } from './settings.ts';

export const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';

const when = z.object({
  dateTime: z.string().optional(),
  date: z.string().optional(),
  timeZone: z.string().optional(),
});
const googleEvent = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: when.optional(),
  end: when.optional(),
  attendees: z.array(z.object({ email: z.string().optional() })).optional(),
  hangoutLink: z.string().optional(),
});
const eventsPage = z.object({
  timeZone: z.string().optional(),
  summary: z.string().optional(),
  items: z.array(googleEvent).default([]),
  nextPageToken: z.string().optional(),
});

const EVENT_FIELDS =
  'id,status,summary,description,location,start,end,attendees(email),hangoutLink';
/** With the calendar's name (`summary`), which reading its events allows. */
const FIELDS = `nextPageToken,timeZone,summary,items(${EVENT_FIELDS})`;
/** Busy times only: Google never sends the titles or details. */
const BUSY_EVENT_FIELDS = 'id,status,start,end';
const BUSY_FIELDS = `nextPageToken,timeZone,items(${BUSY_EVENT_FIELDS})`;

const STATUSES = new Set(['confirmed', 'tentative', 'cancelled']);

/**
 * Whether `id` can be a calendar's or an event's segment of a URL:
 * `encodeURIComponent` leaves `.` and `..` as they are, which would name
 * another endpoint of the API with the owner's token.
 */
function segmentId(id: string): boolean {
  return id !== '.' && id !== '..' && !id.includes('/');
}

/**
 * The ID a held write's event is added under: its operation ID without the
 * dashes, hex being within the base32hex Google takes for a client-made event
 * ID. Google refuses a second event with it, so the write is done once and
 * found again by it (D244).
 */
export function addedEventId(operationId: string): string {
  return operationId.toLowerCase().replace(/[^0-9a-v]/g, '');
}

/**
 * An event's address, on the calendar its listed ID names (`eventIdOn`),
 * telling its guests of a change as the owner chose; refused as not found
 * when either ID cannot be a segment of the address.
 */
function eventUrl(context: RunContext<GoogleSettings>, listedId: string): URL {
  const { id, calendar: on } = eventIdParts(listedId);
  const calendarId = on ?? 'primary';
  if (!segmentId(id) || !segmentId(calendarId))
    throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
  const url = new URL(
    `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`,
  );
  url.searchParams.set('sendUpdates', context.binding(SEND_UPDATES));
  return url;
}

/** The calendar the owner chose for an added event, refused when its id is not one. */
function chosenCalendar(context: RunContext<GoogleSettings>): string {
  const [calendarId = 'primary'] = context.binding(CALENDARS);
  if (!segmentId(calendarId)) throw new ConnectorError('refused', { code: CALENDARS.invalid });
  return calendarId;
}

/**
 * When an event is: the event's own time zone, else the calendar's. Null for an
 * event without times (a cancelled instance stub) or one that ends before it
 * starts.
 */
function eventTime(item: z.infer<typeof googleEvent>, calendarZone: string): EventTime | null {
  const timezone = item.start?.timeZone ?? calendarZone;
  if (item.start?.date && item.end?.date) {
    if (!(item.start.date < item.end.date)) return null;
    return { kind: 'all_day', start_date: item.start.date, end_date: item.end.date, timezone };
  }
  const start = new Date(item.start?.dateTime ?? NaN);
  const end = new Date(item.end?.dateTime ?? NaN);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || !(start < end)) return null;
  return { kind: 'timed', start: start.toISOString(), end: end.toISOString(), timezone };
}

/**
 * The calendar an event is on: its ID (`primary` for the account's main one),
 * its name and the colour the owner's calendar list gives it, or, without the
 * list, the name an `events.list` page gives it and no colour, which the card
 * then picks (D238, D242).
 */
export function eventCalendarOf(
  calendarId: string,
  name: string | undefined,
  color?: string,
): EventCalendar {
  const hex = color?.trim() ?? '';
  return {
    id: calendarId,
    name: name?.trim() || null,
    color: /^#[0-9a-f]{6}$/i.test(hex) ? hex.toLowerCase() : null,
  };
}

const calendarListPage = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        summary: z.string().optional(),
        summaryOverride: z.string().optional(),
        backgroundColor: z.string().optional(),
        primary: z.boolean().optional(),
      }),
    )
    .default([]),
  nextPageToken: z.string().optional(),
});

/** One calendar a read covers: the ID to ask Google with, and how its events name it. */
type Covered = { id: string; calendar: EventCalendar | null };

/**
 * Every calendar of the account a read covers (D242): the owner's calendar
 * list, the main calendar first as `primary`, hidden ones left out, at most
 * `MAX_CALENDARS`. An account connected before Embassys asked for
 * `calendar.calendarlist.readonly` cannot list them, and its read covers the
 * main calendar, named by its events page as before; so does one whose list
 * Google will not give for another reason.
 */
async function coveredCalendars(context: RunContext<GoogleSettings>): Promise<Covered[]> {
  const found: Covered[] = [];
  let token: string | undefined;
  try {
    do {
      const url = new URL(`${CALENDAR_API}/users/me/calendarList`);
      url.searchParams.set('minAccessRole', 'reader');
      url.searchParams.set(
        'fields',
        'nextPageToken,items(id,summary,summaryOverride,backgroundColor,primary)',
      );
      if (token) url.searchParams.set('pageToken', token);
      const page = await context.http.json(url, {
        schema: calendarListPage,
        what: 'calendarList.list',
      });
      for (const item of page.items) {
        if (!segmentId(item.id)) continue;
        const id = item.primary ? 'primary' : item.id;
        const entry = {
          id,
          calendar: eventCalendarOf(id, item.summaryOverride ?? item.summary, item.backgroundColor),
        };
        if (item.primary) found.unshift(entry);
        else found.push(entry);
      }
      token = page.nextPageToken;
    } while (token && found.length < MAX_CALENDARS);
  } catch {
    // The list only says which calendars there are: one Google will not give
    // (no scope for it, or not now) leaves the read on the main calendar.
    return [{ id: 'primary', calendar: null }];
  }
  if (!found.some((c) => c.id === 'primary')) found.unshift({ id: 'primary', calendar: null });
  return found.slice(0, MAX_CALENDARS);
}

/**
 * Lists the calendars of the account that `write_calendar` can add events to
 * (`minAccessRole=owner`, matching `calendar.events.owned`), the main one first
 * as `primary`. Falls back to `primary` when the account lacks list scope or
 * Google refuses the list.
 */
async function writableGoogleCalendars(
  context: RunContext<GoogleSettings>,
): Promise<WriteDestination[]> {
  const found: WriteDestination[] = [];
  let token: string | undefined;
  try {
    do {
      const url = new URL(`${CALENDAR_API}/users/me/calendarList`);
      url.searchParams.set('minAccessRole', 'owner');
      url.searchParams.set(
        'fields',
        'nextPageToken,items(id,summary,summaryOverride,backgroundColor,primary)',
      );
      if (token) url.searchParams.set('pageToken', token);
      const page = await context.http.json(url, {
        schema: calendarListPage,
        what: 'calendarList.list',
      });
      for (const item of page.items) {
        if (!segmentId(item.id)) continue;
        const primary = !!item.primary;
        const id = primary ? 'primary' : item.id;
        const label =
          (item.summaryOverride ?? item.summary)?.trim() || (primary ? 'Primary' : item.id);
        const entry: WriteDestination = primary ? { id, label, primary: true } : { id, label };
        if (primary) found.unshift(entry);
        else found.push(entry);
      }
      token = page.nextPageToken;
    } while (token && found.length < MAX_CALENDARS);
  } catch {
    return [{ id: 'primary', label: 'Primary', primary: true }];
  }
  if (found.length === 0) return [{ id: 'primary', label: 'Primary', primary: true }];
  return found.slice(0, MAX_CALENDARS);
}

/** Each run's calendars, listed at most once. */
const covered = new WeakMap<RunContext<GoogleSettings>, Promise<Covered[]>>();
function calendarsOf(context: RunContext<GoogleSettings>): Promise<Covered[]> {
  let known = covered.get(context);
  if (!known) {
    known = coveredCalendars(context);
    covered.set(context, known);
  }
  return known;
}

export function toCalendarEvent(
  item: z.infer<typeof googleEvent>,
  calendarZone: string,
  calendar?: EventCalendar,
): CalendarEvent | null {
  const time = eventTime(item, calendarZone);
  if (!time) return null;
  return {
    id: item.id,
    title: item.summary ?? null,
    time,
    status: status(item.status),
    description: item.description ?? null,
    location: item.location ?? null,
    attendees: [
      ...new Set((item.attendees ?? []).flatMap((a) => (a.email ? [a.email.toLowerCase()] : []))),
    ].sort(),
    meeting_url: item.hangoutLink ?? null,
    ...(calendar ? { calendar } : {}),
  };
}

function status(value: string | undefined): CalendarEvent['status'] {
  return (STATUSES.has(value ?? '') ? value : 'confirmed') as CalendarEvent['status'];
}

/** An event as a busy block: its time and status, nothing else. */
export function toBusyBlock(
  item: z.infer<typeof googleEvent>,
  calendarZone: string,
): BusyBlock | null {
  const time = eventTime(item, calendarZone);
  if (!time) return null;
  return { id: item.id, time, status: status(item.status) };
}

/**
 * The calendar's own time zone, for events that do not name theirs, and its
 * name: an `events.list` page carries both, which reading events allows, where
 * `calendars.get` would need the calendar's settings too.
 */
async function calendarInfo(context: RunContext<GoogleSettings>, calendarId: string) {
  const page = await context.http.json(
    `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      query: { maxResults: '1', fields: 'timeZone,summary' },
      schema: z.object({ timeZone: z.string().optional(), summary: z.string().optional() }),
      what: 'events.list',
    },
  );
  return { zone: page.timeZone ?? 'UTC', name: page.summary };
}

/** Each calendar's time zone and name, asked at most once per run. */
const infos = new WeakMap<
  RunContext<GoogleSettings>,
  Map<string, Promise<{ zone: string; name: string | undefined }>>
>();
function infoOf(context: RunContext<GoogleSettings>, calendarId: string) {
  let known = infos.get(context);
  if (!known) infos.set(context, (known = new Map()));
  let info = known.get(calendarId);
  if (!info) known.set(calendarId, (info = calendarInfo(context, calendarId)));
  return info;
}

/**
 * Google Calendar as a calendar provider: the SDK builds `read_calendar`,
 * `write_calendar` and `update_calendar` from it.
 */
export const googleCalendar: CalendarProvider<GoogleSettings> = {
  // A read covers every calendar of the account (D242); an added event goes
  // on the one the owner chose. Its guests hear of an added event, a change
  // or a deletion as the owner chose.
  bindings: { write: [CALENDARS, SEND_UPDATES], update: [SEND_UPDATES] },
  writableCalendars: writableGoogleCalendars,

  async list(context, { from, to, titles, pageSize, cursor }) {
    const calendars = await calendarsOf(context);
    const byId = new Map(calendars.map((c) => [c.id, c]));
    return mergedPage({
      calendars: calendars.map((c) => c.id),
      pageSize,
      cursor,
      page: async (calendarId, token) => {
        const url = new URL(`${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`);
        const params = url.searchParams;
        params.set('timeMin', from.toISOString());
        params.set('timeMax', to.toISOString());
        params.set('singleEvents', 'true');
        params.set('orderBy', 'startTime');
        params.set('maxResults', String(pageSize));
        params.set('fields', titles ? FIELDS : BUSY_FIELDS);
        if (token) params.set('pageToken', token);

        const page = await context.http.json(url, { schema: eventsPage, what: 'events.list' });
        const listed = byId.get(calendarId)?.calendar;
        const calendar = titles ? (listed ?? eventCalendarOf(calendarId, page.summary)) : undefined;
        const on = calendarId === 'primary' ? null : calendarId;
        return {
          events: page.items
            .map((item) => toCalendarEvent(item, page.timeZone ?? 'UTC', calendar))
            .filter((e) => e !== null)
            .map((e) => ({ ...e, id: eventIdOn(e.id, on) })),
          next: page.nextPageToken ?? null,
        };
      },
    });
  },

  // A follow reads each listed event again by its ID (`events.get`), on the
  // calendar its ID names (`eventIdOn`).
  async get(context, listedId, { titles }) {
    const { id, calendar: on } = eventIdParts(listedId);
    const calendarId = on ?? 'primary';
    if (!segmentId(id) || !segmentId(calendarId)) return null;
    const url = new URL(
      `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`,
    );
    url.searchParams.set('fields', titles ? EVENT_FIELDS : BUSY_EVENT_FIELDS);
    const item = await context.http.json(url, {
      schema: googleEvent,
      gone: 'null',
      what: 'events.get',
    });
    if (item === null || item.id !== id) return null;
    const same = (event: CalendarEvent | null) => event && { ...event, id: listedId };
    // An event read by its ID does not say the calendar's zone, which its
    // listing gave the events that name none, nor the calendar's name.
    const own = item.start?.timeZone;
    if (own && !titles) return same(toCalendarEvent(item, own));
    const listed = titles
      ? ((await calendarsOf(context).catch(() => [])).find((c) => c.id === calendarId)?.calendar ??
        undefined)
      : undefined;
    if (own && listed) return same(toCalendarEvent(item, own, listed));
    // The name only labels the event: with its own zone, an event whose
    // calendar Google will not describe is given unnamed rather than refused.
    const info = own
      ? await infoOf(context, calendarId).catch(() => null)
      : await infoOf(context, calendarId);
    const calendar = titles
      ? (listed ?? (info ? eventCalendarOf(calendarId, info.name) : undefined))
      : undefined;
    return same(toCalendarEvent(item, own ?? info!.zone, calendar));
  },

  async create(context, input) {
    const calendarId = chosenCalendar(context);
    const url = new URL(`${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`);
    url.searchParams.set('sendUpdates', context.binding(SEND_UPDATES));
    url.searchParams.set('fields', EVENT_FIELDS);
    const id = context.operationId ? addedEventId(context.operationId) : undefined;
    let raw: unknown;
    try {
      raw = await context.http.json(url, {
        method: 'POST',
        json: {
          ...(id ? { id } : {}),
          summary: input.title,
          ...(input.description ? { description: input.description } : {}),
          start: { dateTime: input.from, timeZone: input.timezone },
          end: { dateTime: input.to, timeZone: input.timezone },
        },
      });
    } catch (error) {
      // 409: this write's event is there already, from an earlier attempt.
      const earlier =
        id && error instanceof ConnectorError && error.detail?.startsWith('409')
          ? await googleCalendar.added!(context, context.operationId!)
          : null;
      if (earlier) return earlier;
      throw error;
    }
    const created = googleEvent.safeParse(raw);
    const event = created.success ? toCalendarEvent(created.data, input.timezone) : null;
    if (!event) throw new ConnectorError('invalid_response', 'events.insert');
    return event;
  },

  // A change or a deletion (D261) on the calendar the event's listed ID
  // names, telling its guests as the owner chose on approving.
  async update(context, listedId, changes) {
    const url = eventUrl(context, listedId);
    url.searchParams.set('fields', EVENT_FIELDS);
    const times =
      changes.from && changes.to
        ? {
            start: {
              dateTime: changes.from,
              ...(changes.timezone && { timeZone: changes.timezone }),
            },
            end: { dateTime: changes.to, ...(changes.timezone && { timeZone: changes.timezone }) },
          }
        : {};
    const item = await context.http.json(url, {
      method: 'PATCH',
      json: {
        ...(changes.title !== undefined && { summary: changes.title }),
        ...(changes.description !== undefined && { description: changes.description }),
        ...(changes.location !== undefined && { location: changes.location }),
        ...times,
      },
      schema: googleEvent,
      gone: 'null',
      what: 'events.patch',
    });
    if (item === null) throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
    const event = toCalendarEvent(item, item.start?.timeZone ?? changes.timezone ?? 'UTC');
    if (!event) throw new ConnectorError('invalid_response', 'events.patch');
    return { ...event, id: listedId };
  },

  async remove(context, listedId) {
    const url = eventUrl(context, listedId);
    try {
      await context.http.json(url, { method: 'DELETE', what: 'events.delete' });
    } catch (error) {
      // 410: deleted already, as by an earlier attempt of this write.
      if (error instanceof ConnectorError && error.detail?.startsWith('410')) return;
      if (error instanceof ConnectorError && error.detail?.startsWith('404'))
        throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
      throw error;
    }
  },

  async added(context, operationId) {
    const calendarId = chosenCalendar(context);
    const id = addedEventId(operationId);
    const url = new URL(
      `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`,
    );
    url.searchParams.set('fields', EVENT_FIELDS);
    const item = await context.http.json(url, {
      schema: googleEvent,
      gone: 'null',
      what: 'events.get',
    });
    if (item === null || item.id !== id) return null;
    return toCalendarEvent(item, item.start?.timeZone ?? 'UTC');
  },
};

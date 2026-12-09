/**
 * Outlook calendar over Microsoft Graph v1.0 as a `CalendarProvider`:
 * `calendars` lists the owner's calendars, each one's `calendarView` lists
 * its events (recurring events expanded), `events/{id}` reads one again,
 * changes or deletes it (D261) and `events` adds one. The tools are built by `defineCalendar` in
 * `@embassys/connector-sdk`.
 */
import {
  CALENDARS,
  ConnectorError,
  EVENT_NOT_FOUND,
  eventIdOn,
  eventIdParts,
  flattenMarkup,
  MAX_CALENDARS,
  mergedPage,
  knownZone,
  type BusyBlock,
  type CalendarEvent,
  type CalendarProvider,
  type EventCalendar,
  type EventTime,
  type RunContext,
  type WriteDestination,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import { GRAPH, inMailbox, malformedId, pageQuery, pageToken, segmentId } from './api.ts';
import type { MicrosoftSettings } from './settings.ts';
import { WINDOWS_ZONES } from './windows-zones.ts';

type Context = RunContext<MicrosoftSettings>;

const dateTimeZone = z.object({ dateTime: z.string(), timeZone: z.string().optional() });
const graphEvent = z.object({
  id: z.string(),
  subject: z.string().nullish(),
  body: z.object({ contentType: z.string().optional(), content: z.string().nullish() }).nullish(),
  start: dateTimeZone.nullish(),
  end: dateTimeZone.nullish(),
  isAllDay: z.boolean().nullish(),
  isCancelled: z.boolean().nullish(),
  showAs: z.string().nullish(),
  location: z.object({ displayName: z.string().nullish() }).nullish(),
  attendees: z
    .array(z.object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() }))
    .nullish(),
  onlineMeeting: z.object({ joinUrl: z.string().nullish() }).nullish(),
  originalStartTimeZone: z.string().nullish(),
});
type GraphEvent = z.infer<typeof graphEvent>;
const eventsPage = z.object({
  value: z.array(graphEvent).default([]),
  '@odata.nextLink': z.string().optional(),
});

const EVENT_FIELDS =
  'id,subject,body,start,end,isAllDay,isCancelled,showAs,location,attendees,onlineMeeting,originalStartTimeZone';
/** Busy times only: Graph never sends the titles or details. */
const BUSY_FIELDS = 'id,start,end,isAllDay,isCancelled,showAs,originalStartTimeZone';
/** Every time in UTC, and the description as plain text. */
const PREFER = 'outlook.timezone="UTC", outlook.body-content-type="text"';

/** An instant from Graph's date-time, in UTC as asked: `2026-11-02T09:00:00.0000000`. */
function instant(value: z.infer<typeof dateTimeZone> | null | undefined): Date | null {
  if (!value || (value.timeZone && value.timeZone !== 'UTC')) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(value.dateTime);
  if (!match) return null;
  const date = new Date(`${match[1]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The IANA zone an event was made in: Outlook names it the IANA way or, for
 * events made in Outlook, the Windows way (`GMT Standard Time`), which
 * CLDR's table maps. UTC when it names neither.
 */
export function eventZone(own: string | null | undefined): string {
  if (!own) return 'UTC';
  if (knownZone(own)) return own;
  const mapped = WINDOWS_ZONES[own];
  return mapped && knownZone(mapped) ? mapped : 'UTC';
}

/** When an event is, in the zone it was made in. Null for an event that ends before it starts. */
function eventTime(item: GraphEvent): EventTime | null {
  const timezone = eventZone(item.originalStartTimeZone);
  if (item.isAllDay) {
    const start = item.start?.dateTime.slice(0, 10);
    const end = item.end?.dateTime.slice(0, 10);
    if (!start || !end || !(start < end)) return null;
    return { kind: 'all_day', start_date: start, end_date: end, timezone };
  }
  const start = instant(item.start);
  const end = instant(item.end);
  if (!start || !end || !(start < end)) return null;
  return { kind: 'timed', start: start.toISOString(), end: end.toISOString(), timezone };
}

function status(item: GraphEvent): CalendarEvent['status'] {
  if (item.isCancelled) return 'cancelled';
  return item.showAs === 'tentative' ? 'tentative' : 'confirmed';
}

function description(body: GraphEvent['body']): string | null {
  const content = body?.content?.trim();
  if (!content) return null;
  return body?.contentType?.toLowerCase() === 'html' ? flattenMarkup(content) || null : content;
}

export function toCalendarEvent(item: GraphEvent, calendar?: EventCalendar): CalendarEvent | null {
  const time = eventTime(item);
  if (!time) return null;
  return {
    id: item.id,
    title: item.subject || null,
    time,
    status: status(item),
    description: description(item.body),
    location: item.location?.displayName || null,
    attendees: [
      ...new Set(
        (item.attendees ?? []).flatMap((a) =>
          a.emailAddress?.address ? [a.emailAddress.address.toLowerCase()] : [],
        ),
      ),
    ].sort(),
    meeting_url: item.onlineMeeting?.joinUrl || null,
    ...(calendar ? { calendar } : {}),
  };
}

/** An event as a busy block: its time and status, nothing else. */
export function toBusyBlock(item: GraphEvent): BusyBlock | null {
  const time = eventTime(item);
  return time ? { id: item.id, time, status: status(item) } : null;
}

/** Graph's path for the calendar the owner chose for an added event; `primary` is the account's default calendar. */
function calendarPath(context: Context): string {
  const [id = 'primary'] = context.binding(CALENDARS);
  if (id === 'primary') return `${GRAPH}/me/calendar`;
  if (!segmentId(id)) throw new ConnectorError('refused', { code: CALENDARS.invalid });
  return `${GRAPH}/me/calendars/${encodeURIComponent(id)}`;
}

const graphCalendar = z.object({
  id: z.string(),
  name: z.string().nullish(),
  hexColor: z.string().nullish(),
  isDefaultCalendar: z.boolean().nullish(),
  canEdit: z.boolean().nullish(),
});
const calendarsPage = z.object({
  value: z.array(graphCalendar).default([]),
  '@odata.nextLink': z.string().optional(),
});

/**
 * A calendar as an event names it: its ID, name and the colour the owner gave
 * it in Outlook (`hexColor`; empty for the automatic colour, which is null
 * here and the card picks one). `Calendars.Read` covers it.
 */
export function eventCalendarOf(value: z.infer<typeof graphCalendar>): EventCalendar {
  const color = value.hexColor?.trim() ?? '';
  return {
    id: value.id,
    name: value.name?.trim() || null,
    color: /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null,
  };
}

/** One calendar a read covers: its ID, whether it is the default one, and how its events name it. */
type Covered = { id: string; main: boolean; calendar: EventCalendar };

/**
 * Every calendar of the account a read covers (D242), the default one first,
 * at most `MAX_CALENDARS`, listed at most once per run.
 */
const calendars = new WeakMap<Context, Promise<Covered[]>>();
function calendarsOf(context: Context): Promise<Covered[]> {
  let known = calendars.get(context);
  if (!known) {
    known = (async () => {
      const found: Covered[] = [];
      let cursor: string | undefined;
      do {
        const page = await inMailbox(context, () =>
          context.http.json(`${GRAPH}/me/calendars`, {
            query: {
              $select: 'id,name,hexColor,isDefaultCalendar',
              $top: 50,
              ...pageQuery(cursor),
            },
            schema: calendarsPage,
            what: 'calendars.list',
          }),
        );
        for (const item of page.value) {
          if (!segmentId(item.id) || item.id.includes('@')) continue;
          const entry = {
            id: item.id,
            main: !!item.isDefaultCalendar,
            calendar: eventCalendarOf(item),
          };
          if (entry.main) found.unshift(entry);
          else found.push(entry);
        }
        cursor = pageToken(page['@odata.nextLink']) ?? undefined;
      } while (cursor && found.length < MAX_CALENDARS);
      return found.slice(0, MAX_CALENDARS);
    })();
    calendars.set(context, known);
  }
  return known;
}

/**
 * Lists the calendars of the account that `write_calendar` can add events to
 * (`canEdit !== false`), the default one first as `primary`. Falls back to
 * `primary` when Graph will not list them.
 */
async function writableOutlookCalendars(context: Context): Promise<WriteDestination[]> {
  const found: WriteDestination[] = [];
  let cursor: string | undefined;
  try {
    do {
      const page = await inMailbox(context, () =>
        context.http.json(`${GRAPH}/me/calendars`, {
          query: {
            $select: 'id,name,hexColor,isDefaultCalendar,canEdit',
            $top: 50,
            ...pageQuery(cursor),
          },
          schema: calendarsPage,
          what: 'calendars.list',
        }),
      );
      for (const item of page.value) {
        if (item.canEdit === false) continue;
        if (!segmentId(item.id) || item.id.includes('@')) continue;
        const primary = !!item.isDefaultCalendar;
        const id = primary ? 'primary' : item.id;
        const label = item.name?.trim() || (primary ? 'Calendar' : item.id);
        const entry: WriteDestination = primary ? { id, label, primary: true } : { id, label };
        if (primary) found.unshift(entry);
        else found.push(entry);
      }
      cursor = pageToken(page['@odata.nextLink']) ?? undefined;
    } while (cursor && found.length < MAX_CALENDARS);
  } catch {
    return [{ id: 'primary', label: 'Calendar', primary: true }];
  }
  if (found.length === 0) return [{ id: 'primary', label: 'Calendar', primary: true }];
  return found.slice(0, MAX_CALENDARS);
}

/** An instant as Graph's date-time in UTC: `2026-10-20T09:00:00`. */
function utcDateTime(value: string): string {
  return new Date(value).toISOString().slice(0, 19);
}

/** An event's Graph ID from the ID a read listed, refused as not found when it cannot be one. */
function graphEventId(listedId: string): string {
  const { id } = eventIdParts(listedId);
  if (!segmentId(id)) throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
  return id;
}

/**
 * Outlook calendar as a calendar provider: the SDK builds `read_calendar`,
 * `write_calendar` and `update_calendar` from it.
 */
export const outlookCalendar: CalendarProvider<MicrosoftSettings> = {
  // A read covers every calendar of the account (D242); an added event goes
  // on the one the owner chose. Outlook invites nobody for an event without
  // attendees, so there is no send_updates choice to make.
  bindings: { write: [CALENDARS] },
  writableCalendars: writableOutlookCalendars,

  async list(context, { from, to, titles, pageSize, cursor }) {
    // The list only says which calendars there are: an account Graph lists
    // none of, or will not list, reads its default one, unnamed, as before.
    const covered = await calendarsOf(context).catch(() => []);
    const listed = covered.length ? covered : [{ id: 'primary', main: true, calendar: undefined }];
    const byId = new Map(listed.map((c) => [c.id, c]));
    return mergedPage({
      calendars: listed.map((c) => c.id),
      pageSize,
      cursor,
      page: async (id, token) => {
        const one = byId.get(id)!;
        const path = one.main
          ? `${GRAPH}/me/calendar`
          : `${GRAPH}/me/calendars/${encodeURIComponent(id)}`;
        const page = await inMailbox(context, () =>
          context.http.json(`${path}/calendarView`, {
            query: {
              startDateTime: from.toISOString(),
              endDateTime: to.toISOString(),
              $top: pageSize,
              $orderby: 'start/dateTime',
              $select: titles ? EVENT_FIELDS : BUSY_FIELDS,
              ...pageQuery(token),
            },
            headers: { prefer: PREFER },
            schema: eventsPage,
            what: 'calendarView',
          }),
        );
        const calendar = titles ? one.calendar : undefined;
        return {
          events: page.value
            .map((item) => toCalendarEvent(item, calendar))
            .filter((e) => e !== null)
            .map((e) => ({ ...e, id: eventIdOn(e.id, one.main ? null : id) })),
          next: pageToken(page['@odata.nextLink']),
        };
      },
    });
  },

  // A follow reads each listed event again by its ID, which Graph knows on
  // any calendar; the calendar its listed ID names (`eventIdOn`) labels it.
  async get(context, listedId, { titles }) {
    const { id, calendar: on } = eventIdParts(listedId);
    if (!segmentId(id)) return null;
    const item = await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/events/${encodeURIComponent(id)}`, {
        query: { $select: titles ? EVENT_FIELDS : BUSY_FIELDS },
        headers: { prefer: PREFER },
        schema: graphEvent,
        gone: 'null',
        what: 'events.get',
      }),
    );
    if (item === null || item.id !== id) return null;
    // Its name and colour only label the event, so calendars Graph will not
    // list leave it unnamed rather than failing the follow.
    const calendar = titles
      ? (await calendarsOf(context).catch(() => [])).find((c) =>
          on === null ? c.main : c.id === on,
        )?.calendar
      : undefined;
    const event = toCalendarEvent(item, calendar);
    return event && { ...event, id: listedId };
  },

  // Graph knows an event by its ID on any calendar. Outlook tells a meeting's
  // attendees of the organizer's change or deletion itself.
  async update(context, listedId, changes) {
    const id = graphEventId(listedId);
    const raw = await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/events/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { prefer: PREFER },
        json: {
          ...(changes.title !== undefined && { subject: changes.title }),
          ...(changes.description !== undefined && {
            body: { contentType: 'text', content: changes.description },
          }),
          ...(changes.location !== undefined && { location: { displayName: changes.location } }),
          ...(changes.from &&
            changes.to && {
              start: { dateTime: utcDateTime(changes.from), timeZone: 'UTC' },
              end: { dateTime: utcDateTime(changes.to), timeZone: 'UTC' },
            }),
        },
        gone: 'null',
        what: 'events.update',
      }),
    ).catch((error: unknown) => {
      if (malformedId(error)) return null;
      throw error;
    });
    if (raw === null) throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
    const changed = graphEvent.safeParse(raw);
    const event = changed.success ? toCalendarEvent(changed.data) : null;
    if (!event) throw new ConnectorError('invalid_response', 'events.update');
    // New times were given in UTC; their zone is the one asked for.
    const time =
      event.time.kind === 'timed' && changes.timezone
        ? { ...event.time, timezone: changes.timezone }
        : event.time;
    return { ...event, time, id: listedId };
  },

  async remove(context, listedId) {
    const id = graphEventId(listedId);
    const gone = await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/events/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        gone: 'null',
        what: 'events.delete',
      }),
    ).catch((error: unknown) => {
      if (malformedId(error)) return null;
      throw error;
    });
    if (gone === null) throw new ConnectorError('refused', { code: EVENT_NOT_FOUND });
  },

  async create(context, input) {
    const path = calendarPath(context);
    const raw = await inMailbox(context, () =>
      context.http.json(`${path}/events`, {
        method: 'POST',
        headers: { prefer: PREFER },
        json: {
          subject: input.title,
          ...(input.description
            ? { body: { contentType: 'text', content: input.description } }
            : {}),
          start: { dateTime: utcDateTime(input.from), timeZone: 'UTC' },
          end: { dateTime: utcDateTime(input.to), timeZone: 'UTC' },
          // Graph's own guard against adding the same event twice (D244).
          ...(context.operationId ? { transactionId: context.operationId } : {}),
        },
        what: 'events.create',
      }),
    );
    const created = graphEvent.safeParse(raw);
    const event = created.success ? toCalendarEvent(created.data) : null;
    if (!event) throw new ConnectorError('invalid_response', 'events.create');
    // The event was given in UTC; its zone is the one asked for, as Google records it.
    const time =
      event.time.kind === 'timed' ? { ...event.time, timezone: input.timezone } : event.time;
    return { ...event, time };
  },
};

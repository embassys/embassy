/**
 * A calendar provider as an interface (D153): a connector for another
 * calendar service implements `CalendarProvider` and `defineCalendar` builds
 * `read_calendar`, `write_calendar` and `update_calendar` (D261) from it. The SDK keeps the range and
 * its 30-day limit, busy times that never carry more than when and whether,
 * a page token that repeats, and reading a kept result again by ID.
 */
import type * as z from 'zod';
import {
  defineCapability,
  type BindingOption,
  type Capability,
  type RunContext,
  type WriteDestination,
} from '../connector.ts';
import {
  CALENDARS,
  calendarEventsTool,
  calendarUpdateTool,
  calendarWriteTool,
  eventsInput,
  window,
  type EventChanges,
  type eventsOutput,
  type updateInput,
  type updateOutput,
  type writeInput,
  type writeOutput,
} from '../contracts/calendar.ts';
import { ConnectorError } from '../errors.ts';
import type { BusyBlock, CalendarEvent } from '../kinds.ts';
import { bounded } from '../util.ts';
import { clampRange } from '../windows.ts';
import { PROVIDER_CONCURRENCY, repeated } from './shared.ts';

/** What a read asks: the range, already limited to 30 days, and whether titles show. */
export interface CalendarQuery {
  from: Date;
  to: Date;
  /** False asks for busy times only: fetch no titles or details where the provider allows. */
  titles: boolean;
}

export interface CalendarProvider<Settings> {
  /**
   * One page of the events in the range on every calendar of the account,
   * with recurring events expanded, ordered by start, and the provider's
   * token for the next page (`mergedPage` keeps both over several calendars).
   */
  list: (
    context: RunContext<Settings>,
    query: CalendarQuery & { pageSize: number; cursor: string | undefined },
  ) => Promise<{ events: CalendarEvent[]; next: string | null }>;
  /**
   * One event by ID, for following a kept read: null when it is gone. Left
   * out, a read is not kept, so it cannot be followed.
   */
  get?: (
    context: RunContext<Settings>,
    id: string,
    query: CalendarQuery,
  ) => Promise<CalendarEvent | null>;
  /** Adds one event, inviting nobody; returns it. Left out, no `write_calendar`. */
  create?: (
    context: RunContext<Settings>,
    event: {
      from: string;
      to: string;
      title: string;
      description?: string | undefined;
      timezone: string;
    },
  ) => Promise<CalendarEvent>;
  /**
   * The event an earlier attempt of a held write added, by its operation ID
   * (`context.operationId`), or null when there is none (D244). Only for a
   * provider that names the event it adds by that ID. Left out, a write whose
   * outcome is not known stays so.
   */
  added?: (context: RunContext<Settings>, operationId: string) => Promise<CalendarEvent | null>;
  /**
   * Changes one event by the ID a read listed (`eventIdOn`): each field
   * given replaces the event's own, the rest stay; returns the event as it
   * now is. Refuses an event the account has not got with
   * `EVENT_NOT_FOUND`, before changing anything. With `remove`; left out,
   * no `update_calendar` (D261).
   */
  update?: (
    context: RunContext<Settings>,
    id: string,
    changes: EventChanges,
  ) => Promise<CalendarEvent>;
  /** Deletes one event by the ID a read listed; refuses one it has not got with `EVENT_NOT_FOUND`. */
  remove?: (context: RunContext<Settings>, id: string) => Promise<void>;
  /**
   * Lists the calendars of this account that events can be added to, primary
   * first, for the owner's own writes. Left out, no calendar choice is offered.
   */
  writableCalendars?: (context: RunContext<Settings>) => Promise<WriteDestination[]>;
  /**
   * Choices the owner makes on approving, which the runs read with
   * `context.binding`: `CALENDARS`, which calendar an added event goes on,
   * and `SEND_UPDATES`, where the provider has them, for adding and for
   * changing. A read covers every calendar of the account (`mergedPage`,
   * D242) and takes none.
   */
  bindings?: { read?: BindingOption[]; write?: BindingOption[]; update?: BindingOption[] };
}

/** An event as a read releases it: busy times keep only when and whether. */
function shaped(event: CalendarEvent, titles: boolean): CalendarEvent | BusyBlock {
  return titles ? event : { id: event.id, time: event.time, status: event.status };
}

/**
 * `read_calendar`, `write_calendar` when the provider adds events and
 * `update_calendar` when it changes and deletes them, for one calendar service.
 */
export function defineCalendar<Settings>(
  provider: CalendarProvider<Settings>,
): Capability<Settings, z.ZodObject, z.ZodObject>[] {
  const { get, create, added, update, remove, writableCalendars } = provider;
  const query = (context: RunContext<Settings>, input: z.infer<typeof eventsInput>) => {
    const range = window(input, context.now());
    return { from: range.from, to: range.to, titles: input.show_titles };
  };
  // Kept to the owner's window by when each event happens (D249); null when none of it is inside.
  const kept = (context: RunContext<Settings>, input: z.infer<typeof eventsInput>) => {
    const asked = query(context, input);
    const range = clampRange(asked, context.window);
    return range && { ...asked, ...range };
  };

  const read = defineCapability<Settings, typeof eventsInput, typeof eventsOutput>({
    ...calendarEventsTool,
    ...(provider.bindings?.read && { bindings: provider.bindings.read }),

    async run(context, input) {
      const asked = kept(context, input);
      if (!asked) {
        const range = query(context, input);
        return {
          from: range.from.toISOString(),
          to: range.to.toISOString(),
          events: [],
          next_cursor: null,
        };
      }
      const page = await provider.list(context, {
        ...asked,
        pageSize: input.page_size,
        cursor: input.cursor,
      });
      repeated(page.next, input.cursor);
      return {
        from: asked.from.toISOString(),
        to: asked.to.toISOString(),
        events: page.events.map((event) => shaped(event, asked.titles)),
        next_cursor: page.next,
      };
    },

    // Kept (D37): each listed event read again by its ID, never the range
    // again. An event deleted or changed since is left out or differs, so the
    // core refuses the follow.
    ...(get && {
      keep: {
        async recall(context, raw, { ids }) {
          const asked = query(context, eventsInput.parse(raw));
          const events = await bounded(ids, PROVIDER_CONCURRENCY, async (id) => {
            const event = await get(context, id, asked);
            return event?.id === id ? shaped(event, asked.titles) : null;
          });
          return {
            from: asked.from.toISOString(),
            to: asked.to.toISOString(),
            events: events.filter((event) => event !== null),
            next_cursor: null,
          };
        },
      },
    }),
  });
  const changes =
    update && remove
      ? [
          defineCapability<Settings, typeof updateInput, typeof updateOutput>({
            ...calendarUpdateTool,
            ...(provider.bindings?.update && { bindings: provider.bindings.update }),
            async run(context, input) {
              if (input.delete === true) {
                await remove(context, input.event_id);
                return { status: 'deleted' as const, event_id: input.event_id, event: null };
              }
              const { event_id: id, delete: _, ...fields } = input;
              const event = await update(context, id, fields);
              return { status: 'updated' as const, event_id: id, event: { ...event, id } };
            },
            // The event as it is now, for the owner's preview of a request (D261).
            ...(get && {
              async targets(context: RunContext<Settings>, input: z.output<typeof updateInput>) {
                const now = context.now();
                const event = await get(context, input.event_id, {
                  from: now,
                  to: now,
                  titles: true,
                });
                return event ? [event] : [];
              },
            }),
          }),
        ]
      : [];
  if (!create) return [read, ...changes];

  return [
    read,
    defineCapability<Settings, typeof writeInput, typeof writeOutput>({
      ...calendarWriteTool,
      ...(provider.bindings?.write && { bindings: provider.bindings.write }),
      ...(writableCalendars && {
        destinations: {
          inputField: 'calendar',
          binding: CALENDARS,
          noun: 'calendar',
          list: writableCalendars,
        },
      }),
      async run(context, input) {
        if (new Date(input.to) <= new Date(input.from))
          throw new ConnectorError('invalid_input', 'to must be after from');
        const event = await create(context, input);
        return { status: 'created' as const, event_id: event.id, event };
      },
      ...(added && {
        async reconcile(context: RunContext<Settings>) {
          if (!context.operationId) return null;
          const event = await added(context, context.operationId);
          return event && { status: 'created' as const, event_id: event.id, event };
        },
      }),
    }),
    ...changes,
  ];
}

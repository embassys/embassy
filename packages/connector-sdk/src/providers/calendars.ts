/**
 * One read over every calendar of an account (D242): each calendar's own
 * pages merged into one list ordered by start, and one page token that says
 * where each calendar is. A provider gives the calendars and a page of one;
 * this keeps the order and the token.
 */
import { ConnectorError } from '../errors.ts';
import type { CalendarEvent } from '../kinds.ts';
import { bounded } from '../util.ts';
import { PROVIDER_CONCURRENCY } from './shared.ts';

/** The most calendars of one account a read covers; the rest are left out. */
export const MAX_CALENDARS = 25;

/** One page of one calendar, as the provider gives it. */
export type CalendarPage = { events: CalendarEvent[]; next: string | null };

/** Where a merged read's page token starts it again. */
const PREFIX = 'm1.';

/** Each calendar still open: the token of the page it is on, and how many of that page were given. */
type Place = { token: string | null; given: number };

/** Text as unpadded base64url of its UTF-8, and back. */
function toBase64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function fromBase64url(text: string): string {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(binary, (c) => c.charCodeAt(0)),
  );
}

function encode(places: Map<string, Place>): string {
  return PREFIX + toBase64url(JSON.stringify([...places].map(([id, p]) => [id, p.token, p.given])));
}

function decode(cursor: string): Map<string, Place> {
  try {
    const rows: unknown = JSON.parse(fromBase64url(cursor.slice(PREFIX.length)));
    if (!Array.isArray(rows)) throw new Error('not a list');
    return new Map(
      rows.map((row: unknown) => {
        if (
          !Array.isArray(row) ||
          typeof row[0] !== 'string' ||
          !(row[1] === null || typeof row[1] === 'string') ||
          !Number.isInteger(row[2]) ||
          row[2] < 0
        )
          throw new Error('not a place');
        return [row[0], { token: row[1], given: row[2] }];
      }),
    );
  } catch {
    throw new ConnectorError('invalid_input', 'cursor is not one this read gave');
  }
}

/** Where an event sorts: its start, an all-day event at the start of its day. */
function startOf(event: CalendarEvent): string {
  return event.time.kind === 'timed' ? event.time.start : `${event.time.start_date}T00:00:00.000Z`;
}

/**
 * One page of the events of several calendars, ordered by start (calendars
 * in their given order break ties). With one calendar its own pages and
 * tokens pass through unchanged. A calendar that a later page's token does
 * not name has ended, or was added since the read began, and is left out.
 */
export async function mergedPage(options: {
  calendars: readonly string[];
  pageSize: number;
  cursor: string | undefined;
  page: (calendar: string, token: string | undefined) => Promise<CalendarPage>;
}): Promise<CalendarPage> {
  const { calendars, pageSize, cursor, page } = options;
  if (calendars.length === 1 && !cursor?.startsWith(PREFIX)) return page(calendars[0]!, cursor);

  const places = cursor
    ? decode(cursor)
    : new Map(calendars.map((id) => [id, { token: null, given: 0 }]));
  const open = calendars.filter((id) => places.has(id));
  // Each open calendar's page, less what earlier pages gave.
  const pages = new Map<string, { place: Place; left: CalendarEvent[]; next: string | null }>();
  await bounded(open, PROVIDER_CONCURRENCY, async (id) => {
    const place = places.get(id)!;
    const got = await page(id, place.token ?? undefined);
    pages.set(id, { place: { ...place }, left: got.events.slice(place.given), next: got.next });
  });

  const events: CalendarEvent[] = [];
  while (events.length < pageSize) {
    // A calendar whose page ran out reads its next one before anything is
    // taken, since its next event may come before every other's.
    await bounded(
      open.filter((id) => {
        const p = pages.get(id)!;
        return p.left.length === 0 && p.next !== null;
      }),
      PROVIDER_CONCURRENCY,
      async (id) => {
        const p = pages.get(id)!;
        const token = p.next!;
        const got = await page(id, token);
        if (got.next === token) throw new ConnectorError('invalid_response', 'page token repeated');
        pages.set(id, { place: { token, given: 0 }, left: got.events, next: got.next });
      },
    );
    let first: string | null = null;
    for (const id of open) {
      const head = pages.get(id)!.left[0];
      if (head && (first === null || startOf(head) < startOf(pages.get(first)!.left[0]!)))
        first = id;
    }
    if (first === null) break;
    const p = pages.get(first)!;
    events.push(p.left.shift()!);
    p.place.given += 1;
  }

  const after = new Map<string, Place>();
  for (const id of open) {
    const p = pages.get(id)!;
    if (p.left.length > 0) after.set(id, p.place);
    else if (p.next !== null) after.set(id, { token: p.next, given: 0 });
  }
  return { events, next: after.size ? encode(after) : null };
}

/**
 * An event's ID in a read over several calendars: as the provider gives it on
 * the account's main calendar, and with `@` and its calendar's ID on any
 * other, so a follow finds it again. Provider event IDs have no `@`.
 */
export function eventIdOn(id: string, calendar: string | null): string {
  return calendar === null ? id : `${id}@${calendar}`;
}

/** The provider's event ID and its calendar (null: the main one) from `eventIdOn`. */
export function eventIdParts(id: string): { id: string; calendar: string | null } {
  const at = id.indexOf('@');
  return at === -1 ? { id, calendar: null } : { id: id.slice(0, at), calendar: id.slice(at + 1) };
}

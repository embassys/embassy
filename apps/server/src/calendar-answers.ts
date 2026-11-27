/**
 * A device calendar's answer as the phone sends it, checked into the one
 * shape it is kept in: the events read, or the event created. Anything else
 * is `calendar_answer_invalid`.
 */
import { knownZone } from '@embassys/connector-sdk';

/** The most events one answer may carry; a read covers at most 30 days. */
const MAX_RECORDS = 500;
/** An event's fields, as the calendar contracts name them. */
const FIELDS = [
  'id',
  'title',
  'time',
  'status',
  'description',
  'location',
  'attendees',
  'meeting_url',
] as const;
/** Why a device could not answer, as it reports it; the read fails with it. */
export const REFUSALS = new Set([
  'calendar_not_allowed',
  'calendar_not_chosen',
  'calendar_unavailable',
]);
/** The owner declined on the device, which only an ask to check first allows. */
export const DECLINED = 'calendar_declined';
/**
 * The most an answer may hold once checked, so that sealed it still fits one
 * D1 row (2 MB) with room to spare.
 */
const MAX_ANSWER_BYTES = 1_400_000;

const TEXT_LIMITS: Record<string, number> = {
  id: 1024,
  title: 1024,
  description: 8192,
  location: 1024,
  meeting_url: 2048,
};
const STATUSES = new Set(['confirmed', 'tentative', 'cancelled']);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** An instant with its offset or `Z`, as Python's `fromisoformat` takes it. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export class AnswerInvalid extends Error {
  constructor() {
    super('calendar_answer_invalid');
  }
}

function instant(value: unknown): Date {
  if (typeof value !== 'string' || !INSTANT.test(value)) throw new AnswerInvalid();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new AnswerInvalid();
  return parsed;
}

function zone(value: unknown): string {
  if (typeof value !== 'string' || !value || !knownZone(value)) throw new AnswerInvalid();
  return value;
}

/** How far `zone` is ahead of UTC at `at`, in milliseconds. */
function offsetAt(at: number, zone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(new Date(at))
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const local = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  return local - Math.floor(at / 1000) * 1000;
}

/** The start of a day in a time zone, as an instant. */
function midnight(day: string, zone: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - offsetAt(guess, zone);
  return new Date(guess - offsetAt(first, zone));
}

function date(value: unknown): string {
  if (typeof value !== 'string' || !DATE.test(value)) throw new AnswerInvalid();
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value)
    throw new AnswerInvalid();
  return value;
}

/** An event's time in the contracts' shape, and its bounds. */
function timing(raw: unknown): { time: Record<string, string>; start: Date; end: Date } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AnswerInvalid();
  const given = raw as Record<string, unknown>;
  const timezone = zone(given.timezone);
  let time: Record<string, string>;
  let start: Date;
  let end: Date;
  if (given.kind === 'timed') {
    start = instant(given.start);
    end = instant(given.end);
    time = { kind: 'timed', start: start.toISOString(), end: end.toISOString(), timezone };
  } else if (given.kind === 'all_day') {
    const first = date(given.start_date);
    const last = date(given.end_date);
    time = { kind: 'all_day', start_date: first, end_date: last, timezone };
    start = midnight(first, timezone);
    end = midnight(last, timezone);
  } else throw new AnswerInvalid();
  if (start >= end) throw new AnswerInvalid();
  return { time, start, end };
}

/** Text as the contracts carry it; a long title or description is cut, not refused. */
function text(name: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new AnswerInvalid();
  const limit = TEXT_LIMITS[name]!;
  if (value.length > limit) return name === 'meeting_url' ? null : value.slice(0, limit);
  return value;
}

/**
 * One event as the device reported it, keeping only the asked `fields`.
 * `time` is always checked, because it decides whether the event is in the window.
 */
function checkedEvent(raw: unknown, fields: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AnswerInvalid();
  const given = raw as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(FIELDS as readonly string[]).includes(key)))
    throw new AnswerInvalid();
  const { time, start, end } = timing(given.time);
  const event: Record<string, unknown> = {};
  for (const name of fields) {
    const value = given[name];
    if (name === 'time') event.time = time;
    else if (name === 'id') {
      if (typeof value !== 'string' || value.length < 1 || value.length > TEXT_LIMITS.id!)
        throw new AnswerInvalid();
      event.id = value;
    } else if (name === 'status') {
      const status = value ?? 'confirmed';
      if (typeof status !== 'string' || !STATUSES.has(status)) throw new AnswerInvalid();
      event.status = status;
    } else if (name === 'attendees') {
      // A calendar holds whatever addresses its invitations carried; one that
      // is not an email address is left out rather than failing the read.
      const list = value ?? [];
      if (!Array.isArray(list)) throw new AnswerInvalid();
      event.attendees = [
        ...new Set(
          list
            .filter((a): a is string => typeof a === 'string' && a.length <= 320 && EMAIL.test(a))
            .map((a) => a.toLowerCase()),
        ),
      ]
        .sort()
        .slice(0, 100);
    } else event[name] = text(name, value);
  }
  return { event, start, end };
}

/**
 * The events a device answered a read with: checked, in the window, by start.
 * An event outside the window is dropped rather than refused: the device
 * reports events that touch a window's edge, and the window is what the owner
 * approved.
 */
export function checkedRecords(
  question: { window: { start: string; end: string }; fields: string[] },
  records: unknown,
): { records: Record<string, unknown>[] } {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) throw new AnswerInvalid();
  const begin = new Date(question.window.start);
  const finish = new Date(question.window.end);
  const fields = FIELDS.filter((name) => question.fields.includes(name));
  const kept = records
    .map((raw) => checkedEvent(raw, fields))
    .filter(({ start, end }) => start < finish && end > begin)
    .sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime());
  const answer = { records: kept.map(({ event }) => event) };
  if (new TextEncoder().encode(JSON.stringify(answer)).length > MAX_ANSWER_BYTES)
    throw new AnswerInvalid();
  return answer;
}

/** A device's answer to a new event: the event's ID on that device. */
export function checkedCreated(eventId: unknown): { event_id: string; status: 'created' } {
  if (typeof eventId !== 'string' || eventId.length < 1 || eventId.length > TEXT_LIMITS.id!)
    throw new AnswerInvalid();
  return { event_id: eventId, status: 'created' };
}

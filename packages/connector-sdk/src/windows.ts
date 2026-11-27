/**
 * The time a connection's searches keep to (D249). Its owner sets one per
 * kind of data on each account: a start and an end, each a day
 * (`2026-01-01`), a period before or after today (`-P6M`, `P1Y`, `P0D` for
 * today itself) or open. Every read of that kind on that account keeps to
 * it, whoever asks and under any permission: the core resolves it to days
 * (`windowDays`) and hands them to the run as `RunContext.window`, and the
 * SDK's email, calendar, documents and tasks reads keep the provider's query
 * and the records they release inside them.
 *
 * A call may name a time of its own (`WindowRule.bounds`). When that time
 * reaches outside the window (`outsideWindow`), the core runs it as asked
 * only under a permission its owner approved by hand for that time, and
 * otherwise asks the owner, as it asks for anything new.
 *
 * Days are UTC days, as the email search's date ranges are.
 */
import * as z from 'zod';
import type { Day, SearchNode } from './search.ts';

/** One end of a window: a day, a period from today (`-P6M` before it, `P1Y` after it), or null for open. */
export type WindowEnd = string | null;

/** What the owner set on one kind of data on one of their accounts. */
export interface SearchWindow {
  from: WindowEnd;
  to: WindowEnd;
}

/** A window resolved for one day: the first and last day it keeps, each null when open. */
export interface WindowDays {
  from: Day | null;
  to: Day | null;
}

/** A time range as instants: `from` included, `to` left out; null when open. */
export interface Bounds {
  from: Date | null;
  to: Date | null;
}

/** What a kind's records are limited by, as the apps name it. */
export type WindowField = 'received' | 'start' | 'modified' | 'created';

/**
 * How a read capability keeps to a window: what each record's time is, and
 * the time a call names itself, which the core compares with the window
 * before it runs. `bounds` answers null when the call names no time, and
 * leaves an end it does not name null; an end left open is never outside.
 */
export interface WindowRule {
  field: WindowField;
  bounds(input: Record<string, unknown>): Bounds | null;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERIOD = /^(-?)P(\d{1,4})([DWMY])$/;

/** Whether a string is a real day, `YYYY-MM-DD`. */
export function isDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Whether a value is one end of a window as stored: a day or a period. */
export function isWindowEnd(value: unknown): value is string {
  return typeof value === 'string' && (isDay(value) || PERIOD.test(value));
}

/** One end as the client API takes it. */
export const windowEnd = z
  .string()
  .refine(isWindowEnd, 'a day (YYYY-MM-DD) or a period from today, such as -P6M or P1Y')
  .nullable();

/** A window as the client API takes it. */
export const searchWindow = z.object({ from: windowEnd, to: windowEnd }).strict();

/** Today, as a UTC day. */
export function today(now: Date): Day {
  return now.toISOString().slice(0, 10);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** `day` moved by `count` units; a month that is too short ends the move on its last day. */
export function shiftDay(day: Day, count: number, unit: 'D' | 'W' | 'M' | 'Y'): Day {
  const date = new Date(`${day}T00:00:00Z`);
  if (unit === 'D' || unit === 'W') {
    date.setUTCDate(date.getUTCDate() + count * (unit === 'W' ? 7 : 1));
    return date.toISOString().slice(0, 10);
  }
  const months = date.getUTCMonth() + count * (unit === 'Y' ? 12 : 1);
  const year = date.getUTCFullYear() + Math.floor(months / 12);
  const month = ((months % 12) + 12) % 12;
  const shifted = new Date(
    Date.UTC(year, month, Math.min(date.getUTCDate(), daysInMonth(year, month))),
  );
  return shifted.toISOString().slice(0, 10);
}

/** One end resolved against today: the day itself, or today moved by the period. */
export function resolveEnd(end: string, now: Date): Day {
  const period = PERIOD.exec(end);
  if (!period) return end;
  const count = Number(period[2]) * (period[1] === '-' ? -1 : 1);
  return shiftDay(today(now), count, period[3] as 'D' | 'W' | 'M' | 'Y');
}

/** The days a window keeps today. */
export function windowDays(window: SearchWindow, now: Date): WindowDays {
  return {
    from: window.from === null ? null : resolveEnd(window.from, now),
    to: window.to === null ? null : resolveEnd(window.to, now),
  };
}

/** Whether a window keeps everything: both ends open. */
export function isOpenWindow(window: SearchWindow | WindowDays | null | undefined): boolean {
  return !window || (window.from === null && window.to === null);
}

/** A window that starts after it ends, today; such a window keeps nothing. */
export function windowBackwards(window: SearchWindow, now: Date): boolean {
  const days = windowDays(window, now);
  return days.from !== null && days.to !== null && days.from > days.to;
}

function startOf(day: Day): Date {
  return new Date(`${day}T00:00:00Z`);
}

function dayAfter(day: Day): Date {
  const date = startOf(day);
  date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

/** The window's days as instants: from the start of its first day to the end of its last. */
export function windowBounds(days: WindowDays): Bounds {
  return {
    from: days.from === null ? null : startOf(days.from),
    to: days.to === null ? null : dayAfter(days.to),
  };
}

/**
 * Whether the time a call names reaches outside the window: an end it names
 * that lies outside it. An end it leaves open is kept to the window instead.
 */
export function outsideWindow(bounds: Bounds, days: WindowDays): boolean {
  const window = windowBounds(days);
  const out = (at: Date) =>
    (window.from !== null && at < window.from) || (window.to !== null && at > window.to);
  // A start at the window's end, or an end at its start, keeps nothing inside it.
  if (bounds.from && window.to && bounds.from >= window.to) return true;
  if (bounds.to && window.from && bounds.to <= window.from) return true;
  return (bounds.from !== null && out(bounds.from)) || (bounds.to !== null && out(bounds.to));
}

/** A range kept to the window: the part of it inside, or null when none is. */
export function clampRange(
  range: { from: Date; to: Date },
  days: WindowDays | null | undefined,
): { from: Date; to: Date } | null {
  if (!days) return range;
  const window = windowBounds(days);
  const from = window.from && window.from > range.from ? window.from : range.from;
  const to = window.to && window.to < range.to ? window.to : range.to;
  return from < to ? { from, to } : null;
}

/** Whether a record's time is inside the window; a record whose time is not known is not. */
export function inWindow(
  time: string | null | undefined,
  days: WindowDays | null | undefined,
): boolean {
  if (isOpenWindow(days)) return true;
  if (!time) return false;
  const at = new Date(time);
  if (Number.isNaN(at.getTime())) return false;
  const window = windowBounds(days!);
  return (window.from === null || at >= window.from) && (window.to === null || at < window.to);
}

/** The later of two days, either of which may be open. */
export function laterDay(a: Day | null | undefined, b: Day | null | undefined): Day | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a > b ? a : b;
}

/** The earlier of two days, either of which may be open. */
export function earlierDay(a: Day | null | undefined, b: Day | null | undefined): Day | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a < b ? a : b;
}

/** Inclusive days named by a call (`from` and `to` inputs of days) as instants; null when it names neither. */
export function dayBounds(from: unknown, to: unknown): Bounds | null {
  const first = typeof from === 'string' && isDay(from) ? from : null;
  const last = typeof to === 'string' && isDay(to) ? to : null;
  if (first === null && last === null) return null;
  return {
    from: first === null ? null : startOf(first),
    to: last === null ? null : dayAfter(last),
  };
}

function rangeBounds(node: Extract<SearchNode, { type: 'range' }>): Bounds {
  return {
    from:
      node.start === null ? null : node.startInclusive ? startOf(node.start) : dayAfter(node.start),
    to: node.end === null ? null : node.endInclusive ? dayAfter(node.end) : startOf(node.end),
  };
}

/**
 * The time an email search keeps every message it finds to: the date ranges
 * all of it must match. Null when it can find a message of any date, as a
 * range under NOT or beside a word it may match instead.
 */
export function searchBounds(node: SearchNode): Bounds | null {
  switch (node.type) {
    case 'range':
      return rangeBounds(node);
    case 'and': {
      const parts = node.children.map(searchBounds).filter((b): b is Bounds => b !== null);
      if (!parts.length) return null;
      const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);
      const earlier = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a < b ? a : b);
      return parts.reduce((a, b) => ({ from: later(a.from, b.from), to: earlier(a.to, b.to) }));
    }
    case 'or': {
      const parts = node.children.map(searchBounds);
      if (parts.some((b) => b === null)) return null;
      const all = parts as Bounds[];
      return {
        from: all.some((b) => b.from === null)
          ? null
          : new Date(Math.min(...all.map((b) => b.from!.getTime()))),
        to: all.some((b) => b.to === null)
          ? null
          : new Date(Math.max(...all.map((b) => b.to!.getTime()))),
      };
    }
    default:
      return null;
  }
}

/** An email search kept to the window's days: the search and the days' range, both. */
export function searchWithin(node: SearchNode, days: WindowDays | null | undefined): SearchNode {
  if (!days || isOpenWindow(days)) return node;
  const range: SearchNode = {
    type: 'range',
    start: days.from,
    end: days.to,
    startInclusive: true,
    endInclusive: true,
  };
  return node.type === 'and'
    ? { type: 'and', children: [...node.children, range] }
    : { type: 'and', children: [node, range] };
}

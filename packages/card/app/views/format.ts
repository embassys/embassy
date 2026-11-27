import type { EventTime, SharedRecord } from "../types.ts";

// Dates and calendar arithmetic. Pure functions; no DOM.
export function format(instant: string | number, options: Intl.DateTimeFormatOptions = {}, zone?: string) {
  try { return new Intl.DateTimeFormat(undefined, {...options, ...(zone ? {timeZone:zone} : {})}).format(new Date(instant)); }
  catch { return 'Time unavailable'; }
}
export const date = (instant: string | number, zone?: string) => format(instant, {day:'numeric', month:'short', year:'numeric'}, zone);
export const shortDate = (instant: string | number, zone?: string) => format(instant, {day:'numeric', month:'short'}, zone);
/** When access ends: "18:05" within the next day, otherwise "Nov 10". */
export const endsAt = (instant: string | number, now = Date.now()) =>
  new Date(instant).getTime() - now < 86_400_000 ? format(instant, {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}) : shortDate(instant);
export const time = (instant: string | number, zone?: string) => format(instant, {hour:'2-digit', minute:'2-digit', hourCycle:'h23'}, zone);
export const longDate = (instant: string | number, zone?: string) => format(instant, {weekday:'long', month:'long', day:'numeric'}, zone);

export const DAY = 86400000;
export function dayKey(value: string | number, zone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(value));
  const p = Object.fromEntries(parts.map(p => [p.type,p.value])); return `${p.year}-${p.month}-${p.day}`;
}
export function shiftDay(day: string, offset: number) { return new Date(Date.parse(day + 'T00:00Z') + offset * DAY).toISOString().slice(0,10); }
export function safeZone(zone?: string) {
  try { new Intl.DateTimeFormat(undefined, {timeZone:zone}).format(); return zone || Intl.DateTimeFormat().resolvedOptions().timeZone; }
  catch { return Intl.DateTimeFormat().resolvedOptions().timeZone; }
}
// Convert a calendar boundary to an instant in a named zone, including DST.
export function midnight(day: string, zone: string) {
  const target = Date.parse(day + 'T00:00Z'); let instant = target;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(instant)).map(p => [p.type,p.value]));
    const represented = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    const delta = target - represented; instant += delta; if (!delta) break;
  }
  return instant;
}
export function eventRange(entry: SharedRecord, displayZone?: string) {
  const value = entry.time;
  if (!value) return null;
  // All-day values are floating calendar dates, not instants to shift when
  // another event sets the timeline zone. Timed values retain their instants.
  const zone = safeZone(displayZone || value.timezone);
  const start = value.kind === 'all_day' ? midnight(value.start_date, zone) : Date.parse(value.start);
  const end = value.kind === 'all_day' ? midnight(value.end_date, zone) : Date.parse(value.end);
  return Number.isFinite(start) && end > start ? {start,end} : null;
}
export function describeTime(value?: EventTime) {
  if (!value) return 'Time not shared';
  if (value.kind === 'all_day') {
    const end = shiftDay(value.end_date, -1);
    return 'All day · ' + date(value.start_date + 'T12:00Z','UTC') + (end !== value.start_date ? ' – ' + date(end + 'T12:00Z','UTC') : '');
  }
  const zone = safeZone(value.timezone);
  const same = dayKey(value.start,zone) === dayKey(value.end,zone);
  return date(value.start,zone) + ' · ' + time(value.start,zone) + ' – ' + (same ? '' : date(value.end,zone) + ' · ') + time(value.end,zone) + ' (' + zone + ')';
}

export function initials(value?: string) {
  const [name = ''] = String(value || '').split('@');
  return name.split(/[.\s_-]+/).filter(Boolean).slice(0,2).map(s => s.charAt(0).toUpperCase()).join('') || '?';
}
export function sizeLabel(bytes?: number | null) {
  return bytes == null ? '' : bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
}
// A person keeps one colour everywhere, picked from a stable identifier.
const PALETTE = ['fjord', 'moss', 'ochre', 'heather', 'clay'] as const;
export function personColor(id?: string) {
  // FNV-1a: spreads short handles across all five colours.
  let hash = 0x811c9dc5;
  for (const c of String(id || '')) hash = Math.imul(hash ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago", from `now`. */
export function ago(instant: string | number, now = Date.now()) {
  const seconds = Math.round((new Date(instant).getTime() - now) / 1000);
  if (seconds > -45) return 'just now';
  const words = new Intl.RelativeTimeFormat(undefined, {numeric: 'auto'});
  for (const [unit, size] of [['minute', 60], ['hour', 3600], ['day', 86400]] as const) {
    const next = unit === 'minute' ? 3600 : unit === 'hour' ? 86400 : Infinity;
    if (-seconds < next) return words.format(Math.round(seconds / size), unit);
  }
  return words.format(Math.round(seconds / 86400), 'day');
}

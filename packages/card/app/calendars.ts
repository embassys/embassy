// Which calendar each event is on, and the colour that tells them apart.
// Pure functions over tool data; no DOM, so unit tests import it.
import { recordAccount } from "./accounts.ts";
import type { SharedRecord } from "./types.ts";

/** How many colours the card's palette has (`--calendar-0` to `--calendar-7` in styles.css). */
export const PALETTE_SIZE = 8;

export type CalendarTag = {
  /** Unique on the page: the account and the calendar's ID in it. */
  key: string;
  label: string;
  /** A CSS colour: the provider's `#rrggbb`, else one of the palette's. */
  color: string;
  /** The record named its calendar; otherwise the account stands for it. */
  named: boolean;
};

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const HEX = /^#[0-9a-f]{6}$/i;

type Named = { id?: string; name?: string; color?: string };
function calendarOf(record: SharedRecord): Named | undefined {
  for (const value of [record.calendar, record.plain?.calendar]) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const c = value as Record<string, unknown>;
      const id = text(c.id), name = text(c.name);
      const color = text(c.color);
      if (id || name) return { id, name, color: color && HEX.test(color) ? color.toLowerCase() : undefined };
    }
  }
  return undefined;
}

// FNV-1a, as people's colours: spreads short IDs across the palette.
function slot(key: string) {
  let hash = 0x811c9dc5;
  for (const c of key) hash = Math.imul(hash ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return hash % PALETTE_SIZE;
}

/**
 * Each record's calendar, and the calendars of the page in the order they first
 * appear. A record names its calendar (`calendar`: id, name, colour) where
 * the connector says, else the account it came from stands for it, so a page
 * mixing accounts is told apart even when they cannot name their calendars.
 * A calendar keeps the colour the owner gave it in the provider; the others
 * take a palette colour picked from their key, moved along to one no other
 * calendar on the page has while one is free.
 */
export function pageCalendars(records: SharedRecord[] | undefined) {
  const list = records || [];
  const found = new Map<string, { label: string; account?: string; color?: string; named: boolean }>();
  const keys = list.map(record => {
    const account = recordAccount(record);
    const calendar = calendarOf(record);
    if (!calendar && !account) return undefined;
    const key = `${account?.id ?? ""}\u0000${calendar?.id ?? calendar?.name ?? ""}`;
    if (!found.has(key))
      found.set(key, {label: calendar?.name || account?.label || "Calendar", account: account?.label,
        color: calendar?.color, named: !!calendar?.name});
    return key;
  });
  const used = new Set<number>();
  const colors = new Map<string, string>();
  for (const [key, entry] of found) {
    if (entry.color) { colors.set(key, entry.color); continue; }
    let pick = slot(key);
    for (let i = 0; i < PALETTE_SIZE && used.has(pick); i++) pick = (pick + 1) % PALETTE_SIZE;
    used.add(pick);
    colors.set(key, `var(--calendar-${pick})`);
  }
  // Two calendars with one name (each account's "Calendar") say whose they are.
  const names = new Map<string, number>();
  for (const entry of found.values()) names.set(entry.label, (names.get(entry.label) ?? 0) + 1);
  const tags = new Map<string, CalendarTag>();
  for (const [key, entry] of found) {
    const label = names.get(entry.label)! > 1 && entry.named && entry.account ? `${entry.label} (${entry.account})` : entry.label;
    tags.set(key, {key, label, color: colors.get(key)!, named: entry.named});
  }
  const legend = [...tags.values()];
  return {
    /** Each record's calendar, by position; undefined when it says nothing of one. */
    tags: keys.map(key => key === undefined ? undefined : tags.get(key)),
    /** The page's calendars, shown as a legend when there are several. */
    legend,
    several: legend.length > 1,
  };
}

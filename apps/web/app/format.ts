// Dates, counts and labels in the voice of the design: short, from the
// person's side, and in their locale.
import { capabilityOf, connectorOf, kindDef } from "./catalog";
import type { DataWindow, Setup } from "./types";

export const DAY = 86_400_000;
const locale = undefined;

/** A JSON value as text: a string as it is, nothing as empty, an object or list as JSON. */
export const asText = (v: unknown): string =>
  v == null ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v as number | boolean);

export const human = (s: unknown) => asText(s).replaceAll("_", " ");
export const capital = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
/** A count with the locale's thousands separators: "1,234". */
export const num = (n: number) => n.toLocaleString(locale);
export const plural = (n: number, one: string, many = one + "s") => `${num(n)} ${n === 1 ? one : many}`;

export const at = (s: string | null | undefined) => (s ? new Date(s) : null);

/** "6 Oct", with the year only when it is not this year. */
export function day(s: string | Date | null | undefined) {
  if (!s) return "";
  const d = typeof s === "string" ? new Date(s) : s;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(locale, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** A clock time in the reader's locale, with no leading zero: "13:36" or "1:36 PM". */
export const time = (d: Date) => d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });

export const weekday = (d: Date) => d.toLocaleDateString(locale, { weekday: "short" });

/**
 * A moment ahead, written one way for every deadline, expiry and end: "13:36"
 * today, "tomorrow 13:36", "Wed 13:36" within the week, then "Thu 26 Nov".
 * Midnight is left out, as is the time of anything further off.
 */
export function when(s: string | Date) {
  const d = typeof s === "string" ? new Date(s) : s;
  const now = new Date();
  const clock = d.getHours() || d.getMinutes() ? " " + time(d) : "";
  if (sameDay(d, now)) return clock ? time(d) : "today";
  if (sameDay(d, new Date(now.getTime() + DAY))) return "tomorrow" + clock;
  if (d.getTime() - now.getTime() < 6.5 * DAY) return weekday(d) + clock;
  return `${weekday(d)} ${day(d)}`;
}

export function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * A moment past, written one way everywhere: "just now", "5 min ago", "2 hours
 * ago", "yesterday", "Thursday", then "26 Sep".
 */
export function ago(s: string | number | null | undefined) {
  if (!s) return "";
  const d = new Date(s);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (sameDay(d, now)) {
    const h = Math.floor(diff / 3_600_000);
    return h === 1 ? "an hour ago" : `${h} hours ago`;
  }
  if (sameDay(d, new Date(now.getTime() - DAY))) return "yesterday";
  if (diff < 6 * DAY) return d.toLocaleDateString(locale, { weekday: "long" });
  return day(d);
}

/** Expiry of something waiting: "Expires 13:36", "Expires tomorrow 9:00", "Expires Thu 26 Nov". */
export const expires = (s: string) => "Expires " + when(s);

export function full(s: string | null | undefined) {
  return s ? new Date(s).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "Not yet";
}

export function windowText(w: DataWindow | null | undefined) {
  if (!w) return "Any date";
  if (w.start && w.end) {
    const end = new Date(new Date(w.end).getTime() - 1);
    return sameDay(new Date(w.start), end) ? day(w.start) : `${day(w.start)} – ${day(end)}`;
  }
  const n = w.days ?? 0;
  return w.direction === "future" ? `Next ${n} days` : w.direction === "around" ? `${n} days around today` : `Last ${n} days`;
}

export const paramWindow = (params: Record<string, unknown>, fallback: DataWindow | null) =>
  (params?.window as DataWindow | undefined) ?? fallback;

/** A field's label: the connector's own, its kind's (the catalog), else the field's words. */
export function fieldLabel(setup: Setup | null, field: string, slug: string) {
  const connector = connectorOf(slug);
  return (
    connector?.field_labels?.[field] ||
    kindDef(connector?.kind)?.fields[field] ||
    setup?.catalog.find((c) => c.slug === slug)?.field_labels?.[field] ||
    capital(human(field))
  );
}

export function fieldsText(setup: Setup | null, fields: string[], slug: string) {
  const labels = fields.map((f) => fieldLabel(setup, f, slug));
  if (labels.length <= 2) return labels.join(" and ");
  if (labels.length <= 3) return labels.slice(0, -1).join(", ") + " and " + labels.at(-1);
  return `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more`;
}

/** What a permission shares, briefly: "Everything it reads" when nothing was left out. */
export function scopeText(setup: Setup | null, fields: string[], slug: string, template: string) {
  const all = setup?.catalog.flatMap((c) => c.templates ?? []).find((t) => t.ref === template)?.returned_fields;
  if (all && all.length > 2 && all.every((f) => fields.includes(f))) return "All details";
  return fieldsText(setup, fields, slug);
}

export const templateSlug = (ref: string) => ref.split("@")[0] ?? "";

/**
 * The connector a template reads: from the catalog, else from its id's first
 * word ("profile.email" → envoy_profile, "location.read" → envoy_location). Never a word match on the whole id,
 * which read `profile.email` as email.
 */
export function templateConnector(template: string, setup?: Setup | null) {
  const id = templateSlug(template);
  const found = setup?.catalog.find((c) => c.templates?.some((t) => t.ref === template || t.slug === id));
  if (found) return found.slug;
  // The catalog's capability for it, when the setup does not list the contract.
  const served = capabilityOf(template)?.connectors[0];
  if (served) return served;
  const word = id.split(".")[0] ?? "";
  return word === "profile" ? "envoy_profile" : word === "location" ? "envoy_location" : word;
}

/** A review's connector: published with the review since 2026-10-10, else from its template. */
export const reviewConnector = (r: { template: string; connector_slug?: string | null }, setup?: Setup | null) =>
  r.connector_slug || templateConnector(r.template, setup);

/**
 * A template's name from the catalog: by exact ref, else by its id before the
 * "@". A permission or review may name a contract version the catalog no
 * longer offers, and an older server named reviews `contract@bundle_version`.
 */
export function templateName(setup: Setup | null, ref: string) {
  const all = setup?.catalog.flatMap((c) => c.templates ?? []) ?? [];
  const slug = templateSlug(ref);
  return (all.find((t) => t.ref === ref) ?? all.find((t) => t.slug === slug))?.name || ref;
}

// A connection carries a slug but no category, so the kind is the catalog's
// for its connector (docs/connectors.md#connector-definitions). A slug the
// catalog does not name, such as a connector since withdrawn, is read by
// whole words of the slug. Whole words, never substrings: "envoy_profile"
// ends in "file" and once sorted under Files. The calendar word stays first
// so an Outlook calendar would still sort as a calendar rather than as mail.
export type ResourceKind = "calendar" | "mail" | "document" | "file" | "contact" | "location" | "other";

/** The catalog's kind ids in this app's words: `email` is `mail` here. */
const CATALOG_KINDS: Record<string, ResourceKind> = {
  email: "mail",
  calendar: "calendar",
  document: "document",
  file: "file",
  contact: "contact",
  location: "location",
};

const WORD_KINDS: [ResourceKind, string[]][] = [
  ["calendar", ["calendar"]],
  ["mail", ["mail", "email", "gmail", "outlook"]],
  ["contact", ["contact", "contacts"]],
  ["location", ["location"]],
  ["document", ["notion", "doc", "docs", "document", "documents", "note", "notes"]],
  ["file", ["drive", "file", "files", "dropbox", "box", "onedrive"]],
];

/** What kind of information a connector holds, for icons, grouping and wording. */
export function kindOf(slug: string | null | undefined): ResourceKind {
  const value = (slug ?? "").toLowerCase();
  const known = connectorOf(value)?.kind;
  if (known) return CATALOG_KINDS[known] ?? "other";
  const words = new Set(value.split(/[^a-z0-9]+/));
  return WORD_KINDS.find(([, names]) => names.some((w) => words.has(w)))?.[0] ?? "other";
}

export const kindName: Record<ResourceKind, string> = {
  calendar: "Calendar",
  mail: "Email",
  document: "Documents",
  file: "Files",
  contact: "Contact details",
  location: "Location",
  other: "Data",
};

const KIND_ICONS: Record<ResourceKind, string> = {
  calendar: "calendar",
  mail: "mail",
  document: "file",
  file: "file",
  contact: "person",
  location: "pin",
  other: "file",
};

/** The catalog's kind symbols as this app's icons; one it does not know is a file. */
const SYMBOL_ICONS: Record<string, string> = {
  envelope: "mail",
  calendar: "calendar",
  doc: "file",
  folder: "file",
  person: "person",
  location: "pin",
};

/** The icon for a connector's kind: the catalog's symbol, else by the kind read off the slug. */
export const kindIcon = (slug: string | null | undefined) => {
  const symbol = kindDef(connectorOf(slug)?.kind)?.symbol;
  return symbol ? SYMBOL_ICONS[symbol] ?? "file" : KIND_ICONS[kindOf(slug)];
};

/**
 * What a request or permission is for ("Email", "Calendar", "Contact
 * details"), named by kind rather than provider. A requester asks for a kind
 * of information without knowing which provider the owner uses, and the owner
 * may change it later, so provider names such as Gmail appear only with the
 * owner's accounts.
 */
export function capability(slug: string | null | undefined): string {
  if (!slug) return "Data";
  return kindDef(connectorOf(slug)?.kind)?.display_name ?? kindName[kindOf(slug)];
}

/** The product's own name ("Google Calendar", "Gmail"), for the owner's own accounts; the kind when the catalog has none. */
export const serviceName = (slug: string | null | undefined) => connectorOf(slug)?.display_name ?? capability(slug);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * The named IANA zone when the browser knows it, else undefined: the reader's
 * own zone. An event's times are drawn in the zone it is labelled with.
 */
export function knownZone(zone: unknown): string | undefined {
  if (typeof zone !== "string" || !zone.trim()) return undefined;
  try {
    new Intl.DateTimeFormat(locale, { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** Hours since that zone's midnight, such as 10.5 for 10:30. */
export function hourIn(d: Date, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(d);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return part("hour") + part("minute") / 60;
}

/** The calendar day in that zone, for telling whether two times share one. */
export const dayIn = (d: Date, timeZone?: string) => d.toLocaleDateString("en-CA", { timeZone });

export interface ParamFact {
  label: string;
  text: string;
  /** The exact value when it is a date and time, kept for machines and tests. */
  datetime?: string;
}

/** Only the values a person can check, not internal filters or cursors. */
export function paramFacts(params: Record<string, unknown>): ParamFact[] {
  // Times in the zone the request names beside them, as the event will be.
  const timeZone = knownZone(params?.timezone);
  return Object.entries(params || {})
    .filter(([k]) => k !== "window")
    .map(([k, v]) => {
      const label = capital(human(k));
      if (typeof v === "string" && ISO.test(v))
        return { label, text: new Date(v).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone }), datetime: v };
      return { label, text: Array.isArray(v) ? v.join(", ") : asText(v) };
    });
}

export const paramsText = (params: Record<string, unknown>) => paramFacts(params).map((f) => `${f.label}: ${f.text}`);

export const possessive = (name: string) => (name.endsWith("s") ? name + "’" : name + "’s");
export const firstName = (name: string) => name.split(/\s+/)[0] || name;

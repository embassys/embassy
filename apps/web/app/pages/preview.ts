// What a template's records are and how a request draws them: the whole
// resource part by part, each template field standing for one part, and
// made-up results shaped by the request's filters. The same model as the
// phone apps' request sheet.

import { capabilityOf } from "../catalog";
import { asText, kindOf as resourceKind } from "../format";
import type { SearchWords } from "../types";
import { firstValue } from "../ui/Search";

export type Kind = "email" | "event" | "availability" | "document" | "contact" | "location" | "other";
export type Role =
  | "sender" | "to" | "cc" | "date" | "subject" | "snippet" | "body" | "attachments"
  | "title" | "start" | "end" | "location" | "attendees" | "description" | "link" | "status"
  | "owner" | "shared" | "created" | "comments"
  | "name" | "address" | "phone" | "handle"
  | "position" | "accuracy";

/** The catalog's renderers as this page's kinds; `generic` draws labelled fields. */
const RENDERERS: Record<string, Kind> = {
  email: "email",
  events: "event",
  availability: "availability",
  documents: "document",
  contact: "contact",
  location: "location",
  generic: "other",
};

const key = (field: string) => field.toLowerCase().replaceAll(" ", "_");

/**
 * The connector's kind (`format.ts`), refined by the template and its fields.
 * `busy` marks a calendar read approved without titles (`calendar.read` with
 * `show_titles` off), which shares busy blocks like an availability read.
 */
export function kindOf(slug: string, template: string, fields: string[], busy = false, ref?: string): Kind {
  // The capability's layout (catalog `renderer`) when the contract is known;
  // a busy-only read draws as busy times whatever its capability.
  const drawn = RENDERERS[capabilityOf(ref)?.renderer ?? ""];
  if (drawn) return busy && drawn === "event" ? "availability" : drawn;
  const name = template.toLowerCase();
  const keys = new Set(fields.map(key));
  const kind = resourceKind(slug);
  if (kind === "mail") return "email";
  if (kind === "calendar")
    return busy || name.includes("availab") || ["busy", "busy_intervals", "busy_times"].some((k) => keys.has(k)) ? "availability" : "event";
  // The position of the owner's location device (envoy_location), asked of it each time.
  if (kind === "location") return "location";
  if (kind === "document" || kind === "file" || keys.has("blocks_text")) return "document";
  // The owner's own contact details (envoy_profile). Without a kind of its own
  // every field had no role and the preview said nothing would be shared.
  if (kind === "contact") return "contact";
  return "other";
}

const roles: Record<Exclude<Kind, "other">, Record<string, Role>> = {
  email: {
    from: "sender", sender: "sender", to: "to", recipients: "to", cc: "cc",
    date: "date", received: "date", received_at: "date", sent_at: "date", subject: "subject", snippet: "snippet",
    body: "body", body_text: "body", body_html: "body", message_text: "body", formatted_message: "body",
    attachments: "attachments", attachment: "attachments",
  },
  event: {
    summary: "title", title: "title", name: "title", start: "start", time: "start", when: "start",
    busy: "start", busy_intervals: "start", busy_times: "start", end: "end", location: "location",
    attendees: "attendees", guests: "attendees", description: "description", notes: "description",
    meeting_url: "link", link: "link", conference: "link", status: "status",
  },
  availability: {},
  document: {
    title: "title", name: "title", parent: "location", location: "location", folder: "location",
    owner: "owner", created_by: "owner", author: "owner", shared_with: "shared", collaborators: "shared",
    created_at: "created", created_time: "created", created: "created",
    last_edited_at: "date", last_edited_time: "date", edited: "date", updated_at: "date", modified_at: "date", date: "date",
    url: "link", link: "link",
    snippet: "snippet", preview: "snippet", summary: "snippet",
    blocks_text: "body", body_text: "body", text: "body", body: "body", content: "body", markdown: "body",
    comments: "comments", attachments: "attachments", files: "attachments",
  },
  contact: {
    display_name: "name", name: "name", email: "address", email_address: "address",
    phone_number: "phone", phone: "phone", handle: "handle",
  },
  location: { latitude: "position", longitude: "position", accuracy_m: "accuracy", captured_at: "date" },
};
roles.availability = roles.event;

export function roleOf(kind: Kind, field: string): Role | undefined {
  return kind === "other" ? undefined : roles[kind][key(field)];
}

export interface Part {
  label: string;
  roles: Role[];
}

/** The whole resource, part by part, whether or not a request asks for it. */
export function anatomy(kind: Kind): Part[] {
  const p = (label: string, ...r: Role[]) => ({ label, roles: r });
  switch (kind) {
    case "email":
      return [p("From", "sender"), p("To", "to"), p("Cc", "cc"), p("Date", "date"), p("Subject", "subject"),
        p("Preview", "snippet"), p("Message", "body"), p("Attachments", "attachments")];
    case "event":
    case "availability":
      return [p("Title", "title"), p("When", "start", "end"), p("Where", "location"), p("Guests", "attendees"),
        p("Notes", "description"), p("Meeting link", "link"), p("Status", "status")];
    case "document":
      return [p("Title", "title"), p("In", "location"), p("Owner", "owner"), p("Shared with", "shared"),
        p("Created", "created"), p("Edited", "date"), p("Preview", "snippet"), p("Content", "body"),
        p("Comments", "comments"), p("Attachments", "attachments"), p("Link", "link")];
    case "contact":
      return [p("Name", "name"), p("Email address", "address"), p("Phone number", "phone"), p("Sharing handle", "handle")];
    case "location":
      return [p("Where", "position"), p("Accuracy", "accuracy"), p("When", "date")];
    default:
      return [];
  }
}

/** What an action writes: the email it sends or the event it adds. */
export function actionAnatomy(kind: Kind): Part[] {
  const p = (label: string, ...r: Role[]) => ({ label, roles: r });
  if (kind === "email") return [p("To", "to"), p("Cc", "cc"), p("Subject", "subject"), p("Message", "body"), p("Attachments", "attachments")];
  if (kind === "document") return [p("Title", "title"), p("Content", "body"), p("Shared with", "shared"), p("Attachments", "attachments")];
  if (kind === "event" || kind === "availability")
    return [p("Title", "title"), p("When", "start", "end"), p("Where", "location"), p("Guests", "attendees"), p("Notes", "description"), p("Meeting link", "link")];
  return [];
}

/**
 * The parts of the whole resource (or of what an action writes), each with
 * the template's fields that fill it: a part with none is not asked for.
 * The owner's request page and the requester's sent-request page share it.
 */
export const resourceParts = (kind: Kind, fields: string[], action = false) =>
  (action ? actionAnatomy(kind) : anatomy(kind)).map((p) => ({ ...p, fields: fields.filter((f) => f !== "id" && p.roles.includes(roleOf(kind, f) as Role)) }));

export const noun = (kind: Kind): [string, string] =>
  kind === "email" ? ["email", "emails"] : kind === "event" ? ["event", "events"] : kind === "availability" ? ["busy time", "busy times"] : kind === "document" ? ["document", "documents"] : kind === "contact" ? ["contact details", "contact details"] : kind === "location" ? ["location", "locations"] : ["result", "results"];

export type Values = Partial<Record<Role, string>>;
export interface Result {
  parts: Values;
  /** Start and end, so a card can draw a date tile and a time range. */
  span?: [Date, Date];
  /** Whole days, drawn without times. */
  allDay?: boolean;
}

const firstParam = (params: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = params[k];
    if (typeof v === "string" && v) return v;
    if (Array.isArray(v) && typeof v[0] === "string") return v[0] as string;
  }
  return undefined;
};

/** Made-up results shaped by the request's filters; every part has a value. */
export function examples(kind: Kind, params: Record<string, unknown>, account = "you@example.test", words?: SearchWords | null): Result[] {
  // A search such as `from:billing@acme.test subject:invoice` gives its sender
  // and topic: from its rows in plain words when the service sent them, else
  // read from the query itself.
  const search = kind === "email" && typeof params.query === "string" ? params.query : "";
  const rows = search ? words?.rows : undefined;
  const term = (field: string) => search.match(new RegExp(`(?:^|[\\s(])${field}:(?:"([^"]+)"|([^\\s()]+))`, "i"))?.slice(1).find(Boolean);
  const bare = search.replace(/\b(?:from|to|cc|subject|date):(?:"[^"]*"|\[[^\]]*\]|\S+)|\b(?:AND|OR|NOT)\b|[()+-]/g, " ").trim().split(/\s+/)[0];
  const sender =
    (rows ? firstValue(rows, ["From"]) : search ? term("from") : undefined) ?? firstParam(params, ["senders", "sender", "from"]) ?? "billing@northwind.example";
  const topic = rows
    ? firstValue(rows, ["Subject has"]) ?? firstValue(rows, ["Mentions"])
    : search
      ? term("subject") ?? (bare || undefined)
      : firstParam(params, ["subjects", "subject", "query", "keywords"]);
  const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
  const day = (n: number) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + n);
    return d;
  };
  const at = (n: number, h: number) => new Date(day(n).getTime() + h * 3_600_000);
  const short = (d: Date) => d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const stamp = (d: Date) => d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const range = (d: Date, e: Date) => stamp(d) + " – " + e.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  switch (kind) {
    case "email":
      return [
        { parts: { sender, to: account, cc: "finance@northwind.example", date: stamp(at(-1, 9.25)), subject: topic ? `${cap(topic)} for September` : "Your invoice for September",
          snippet: "Please find attached the invoice for September. The total due is £240.00…",
          body: "Hi Alex,\n\nPlease find attached the invoice for September. The total due is £240.00 by 15 October.\n\nThank you,\nNorthwind Billing",
          attachments: "Invoice-September.pdf" } },
        { parts: { sender, to: account, cc: "finance@northwind.example", date: stamp(at(-4, 16.25)), subject: "Receipt for your payment",
          snippet: "Thanks, we have received your payment of £240.00. No further action is needed.",
          body: "Thanks, we have received your payment of £240.00. No further action is needed.", attachments: "Receipt-0921.pdf" } },
        { parts: { sender, to: account, cc: "team@northwind.example", date: stamp(at(-9, 11.25)), subject: topic ? `${cap(topic)}: August statement` : "Your August statement",
          snippet: "Your statement for August is ready. Nothing is due this month.",
          body: "Your statement for August is ready. Nothing is due this month.", attachments: "Statement-August.pdf" } },
      ];
    case "event":
    case "availability": {
      const ev = (title: string, n: number, s: number, e: number, more: Values): Result => ({
        parts: { title, start: range(at(n, s), at(n, e)), ...more }, span: [at(n, s), at(n, e)],
      });
      return [
        ev("Design review", 1, 10, 11, { location: "Studio 4", attendees: "Riley Chen, June Park", description: "Walk through the new layouts.", link: "meet.example.test/design-review", status: "Confirmed" }),
        ev("Lunch with Sam", 1, 12.5, 13.25, { location: "Harbour Café", attendees: "Sam Okafor", description: "Catch up before the offsite.", status: "Confirmed" }),
        ev("Planning", 2, 14.5, 15.5, { location: "Room 2", attendees: "June Park", description: "Plan next week.", link: "meet.example.test/planning", status: "Tentative" }),
      ];
    }
    case "document": {
      const w = topic ? cap(topic) : "Offsite";
      return [
        { parts: { title: `${w} plan`, location: "Team space › Planning", owner: "Alex Morgan", shared: "June Park, Sam Okafor", created: short(day(-18)), date: short(day(-3)),
          snippet: "Goals, agenda and travel for the October offsite.", body: "Goals\nAgree the roadmap for Q1 and meet the new team in person.", comments: "2 comments", attachments: "venue-map.pdf", link: "docs.google.com/document/d/1aB3offsitePlan" } },
        { parts: { title: `${w} budget`, location: "Team space › Finance", owner: "Alex Morgan", shared: "June Park", created: short(day(-16)), date: short(day(-1)),
          snippet: "Venue, travel and dinner, with what is already paid.", body: "Venue £2,400, paid.\nTravel £1,150, booked.", comments: "No comments", attachments: "quote.pdf", link: "docs.google.com/document/d/1aB3offsiteBudget" } },
        { parts: { title: `${w} travel notes`, location: "Personal › Notes", owner: "Alex Morgan", shared: "Only you", created: short(day(-11)), date: short(day(-8)),
          snippet: "Trains from London at 08:30; rooms for two nights.", body: "Trains from London at 08:30.", comments: "No comments", attachments: "tickets.pdf", link: "docs.google.com/document/d/1aB3offsiteTravel" } },
      ];
    }
    case "contact":
      return [{ parts: { name: "Alex Morgan", address: account, phone: "+44 20 7946 0000", handle: "alex" } }];
    case "location":
      // Not made-up coordinates: what each part is, since a position is read only when asked.
      return [{ parts: { position: "Where you are at that moment", accuracy: "How close that is, in metres", date: "When your device found it" } }];
    default:
      return [];
  }
}

const stamp = (d: Date) => d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const clock = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const iso = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\d(T|$)/.test(v);

/** A catalog value as reading text: names for lists, filenames for files. */
function text(value: unknown): string | undefined {
  if (value == null || value === "") return undefined;
  if (Array.isArray(value)) {
    const items = value.map((v) => (v && typeof v === "object" ? (v as Record<string, unknown>).filename ?? (v as Record<string, unknown>).name : v)).filter((v) => v != null && v !== "");
    return items.length ? items.map(String).join(", ") : undefined;
  }
  if (iso(value)) return value.includes("T") ? stamp(new Date(value)) : new Date(value + "T12:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  if (typeof value === "object") return undefined;
  return asText(value);
}

/** A span from a catalog time: timed start and end, or whole days. */
function spanOf(value: unknown): [Date, Date] | undefined {
  const t = value as { kind?: string; start?: string; end?: string; start_date?: string; end_date?: string } | null;
  if (t?.kind === "timed" && t.start && t.end) return [new Date(t.start), new Date(t.end)];
  if (t?.kind === "all_day" && t.start_date && t.end_date) return [new Date(t.start_date + "T00:00"), new Date(t.end_date + "T00:00")];
  return undefined;
}

/** The owner's own records from the service's preview, drawn like the examples. */
export function fromRecords(kind: Kind, records: Record<string, unknown>[]): Result[] {
  // A busy-times summary; a calendar read without titles returns events with only their times.
  if (kind === "availability" && records.some((r) => Array.isArray(r.busy)))
    return records
      .flatMap((r) => (Array.isArray(r.busy) ? (r.busy as { start: string; end: string }[]) : []))
      .map((b) => {
        const span: [Date, Date] = [new Date(b.start), new Date(b.end)];
        return { parts: { start: stamp(span[0]) + " – " + clock(span[1]) }, span };
      });
  return records.map((record) => {
    const parts: Values = {};
    let span: [Date, Date] | undefined;
    let allDay = false;
    for (const [field, value] of Object.entries(record)) {
      const role = roleOf(kind, field);
      if (!role || parts[role]) continue;
      const when = role === "start" ? spanOf(value) : undefined;
      if (when) {
        span = when;
        allDay = (value as { kind: string }).kind === "all_day";
        parts.start = allDay
          ? when[0].toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }) + " · All day"
          : stamp(when[0]) + " – " + clock(when[1]);
        continue;
      }
      // An HTML body is shown only when there is no plain text, as reading text.
      if (field === "body_html" && text(record.body_text)) continue;
      const reading = field === "body_html" && typeof value === "string" ? new DOMParser().parseFromString(value, "text/html").body.textContent?.trim() : value;
      const shown = text(reading);
      if (shown) parts[role] = shown;
    }
    return { parts, span, allDay };
  });
}

/** Only what is shared: parts whose fields are included. */
export function limited(result: Result, kind: Kind, fields: string[], included: string[]): Result {
  const shared = new Set(fields.filter((f) => included.includes(f)).map((f) => roleOf(kind, f)).filter(Boolean) as Role[]);
  if (shared.has("end")) shared.add("start");
  const parts: Values = {};
  for (const [r, v] of Object.entries(result.parts)) if (shared.has(r as Role)) parts[r as Role] = v;
  return { parts, span: shared.has("start") ? result.span : undefined, allDay: result.allDay };
}

/** A request's own action, drawn from its inputs. */
export function actionValues(kind: Kind, params: Record<string, unknown>): Values {
  const values: Values = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === "timezone") continue;
    const role = roleOf(kind, k);
    if (!role) continue;
    const formatItem = (item: unknown) => {
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const name = typeof obj.filename === "string" ? obj.filename : typeof obj.name === "string" ? obj.name : undefined;
        if (name) return name;
      }
      return String(item);
    };
    const text = Array.isArray(v) ? v.map(formatItem).join(", ") : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v)
      ? new Date(v).toLocaleString(undefined, role === "end" ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
      : String(v);
    values[role] = text;
  }
  if (values.end) {
    values.start = values.start ? values.start + " – " + values.end : values.end;
    delete values.end;
  }
  if (values.start && typeof params.timezone === "string") values.start += ` (${params.timezone})`;
  return values;
}

/**
 * A held write's input in the names a request's own inputs use: an event's
 * `from` and `to` are its start and end.
 */
export function firstWriteParams(input: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!input) return {};
  const { from, to, ...rest } = input;
  return typeof from === "string" && typeof to === "string" && "title" in input
    ? { ...rest, start: from, end: to }
    : input;
}

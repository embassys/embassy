// Exact results and actions drawn as the resource they are: an email as an
// email, an event as an event, contact details as a contact card and a
// document as a document. The same parts as the request page's examples
// (preview.ts) and the phone apps' exact review, read from the real record.
//
// This is an exact-content review: everything that would be delivered stays
// visible. A card shows what reads naturally; any other non-empty field is a
// quiet row under it; and "All fields" keeps every field with its exact value,
// ids and empty ones included. A record of no known shape keeps the plain
// field list, as before 2026-10-08, when every record was drawn that way.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { asText, capital, human, num, templateConnector } from "../format";
import { changeLines } from "../plain";
import type { Setup } from "../types";
import { Avatar } from "../ui/bits";
import { Icon } from "../ui/icons";
import { Linked } from "../ui/Linked";
import { docsHref, OpenInDocs } from "../ui/OpenInDocs";
import { kindOf as previewKind } from "./preview";

type Rec = Record<string, unknown>;
export type RecordKind = "email" | "event" | "availability" | "contact" | "document" | "location" | "other";

// ------------------------------------------------------------------ values

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined);

/** Names for a list: plain strings, or a person or file object's name. */
function names(v: unknown): string[] {
  const items = Array.isArray(v) ? v : v == null || v === "" ? [] : [v];
  return items
    .map((x) => (x && typeof x === "object" ? str((x as Rec).email) ?? str((x as Rec).display_name) ?? str((x as Rec).name) ?? JSON.stringify(x) : str(x)))
    .filter((x): x is string => !!x);
}

const isEmpty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as Rec).length);

/** A value exactly, as text: strings as they are, lists joined, objects as JSON. */
function exact(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => x == null || typeof x !== "object")) return v.map(asText).join(", ");
  if (v && typeof v === "object") return JSON.stringify(v, null, 2);
  return asText(v);
}

const date = (v: unknown) => {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(/^\d{4}-\d\d-\d\d$/.test(s) ? s + "T12:00" : s);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const thisYear = (d: Date) => d.getFullYear() === new Date().getFullYear();
const dayText = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", ...(thisYear(d) ? {} : { year: "numeric" }) });
const clock = (d: Date, timeZone?: string) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
const stamp = (d: Date) => dayText(d) + ", " + clock(d);
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "Riley Chen <riley@example.test>" as a name and an address. */
function person(value: string | undefined): { name?: string; address?: string } {
  if (!value) return {};
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (m) return { name: m[1] || undefined, address: m[2] };
  return value.includes("@") ? { address: value.trim() } : { name: value.trim() };
}

/**
 * An HTML body as reading text: line breaks and the ends of blocks start new
 * lines, list items a bullet, and nothing in it is rendered or fetched (the
 * parsed document is inert). The Apple app's `PlainText.fromHTML` does the same.
 */
export function htmlText(html: string): string {
  let text = html
    .replace(/<(head|style|script|title|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    // A block starts and ends a line: "line<p>para</p>" is two lines.
    .replace(/<\/?(p|div|h[1-6]|tr|blockquote|pre|table|ul|ol)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  if (typeof DOMParser !== "undefined") text = new DOMParser().parseFromString("<body>" + text.replace(/</g, "&lt;"), "text/html").body.textContent ?? text;
  return text
    .replace(/[ \t ]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
const sameWords = (a: string, b: string) => words(a) === words(b);

// ------------------------------------------------------------------ kinds


/** What these records are: by the capability's layout (catalog `renderer`) or the template's connector, else by their fields. */
export function recordKind(template: string, records: Rec[], setup?: Setup | null): RecordKind {
  const fields = [...new Set(records.flatMap((r) => Object.keys(r)))];
  const slug = templateConnector(template, setup);
  const kind = previewKind(slug, template, fields, false, template);
  if (kind !== "other") return kind;
  // A connector of no known kind: read the shape of the records themselves.
  const has = (...keys: string[]) => keys.some((k) => fields.includes(k));
  if (has("subject", "received_at", "body_text", "body_html")) return "email";
  if (has("busy")) return "availability";
  if (has("time") || (has("title") && has("start"))) return "event";
  if (has("content", "blocks_text", "last_edited_at", "modified_at")) return "document";
  if (has("display_name", "phone_number", "handle")) return "contact";
  if (has("latitude") && has("longitude")) return "location";
  return "other";
}

// ------------------------------------------------------------------ pieces

/** Every field exactly, ids and empty ones too, folded away under the card. */
function AllFields({ record }: { record: Rec }) {
  // Drawn only once opened, so a closed list adds nothing to the page's text.
  const [open, setOpen] = useState(false);
  if (!Object.keys(record).length) return null;
  return (
    <details className="rc-all" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>All fields</summary>
      {open && <Facts record={record} />}
    </details>
  );
}

/** A record as a plain list of fields: the fallback for an unknown shape. */
export function Facts({ record }: { record: Rec }) {
  return (
    <dl className="kv">
      {Object.entries(record).map(([k, v]) => {
        const text = exact(v);
        return (
          <div key={k}>
            <dt>{capital(human(k))}</dt>
            <dd className={isEmpty(v) ? "nil" : text.length > 240 || text.includes("\n") ? "long" : undefined}>{isEmpty(v) ? "Empty" : text}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Fields the card did not draw, as quiet rows, so nothing delivered is hidden. */
function Others({ record, drawn }: { record: Rec; drawn: string[] }) {
  const rest = Object.entries(record).filter(([k, v]) => !drawn.includes(k) && k !== "id" && !isEmpty(v));
  if (!rest.length) return null;
  return (
    <dl className="rc-rows rc-others">
      {rest.map(([k, v]) => (
        <div key={k}>
          <dt>{capital(human(k))}</dt>
          <dd>{exact(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Rows({ rows }: { rows: [string, ReactNode | undefined][] }) {
  const shown = rows.filter(([, v]) => v != null && v !== "");
  if (!shown.length) return null;
  return (
    <dl className="rc-rows">
      {shown.map(([label, v]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Long text, clamped to a dozen lines with a way to read all of it. */
/**
 * Reading text, clamped until opened, with its links drawn as links. `plain`
 * keeps it as written, for words an agent asks to send or add: the owner
 * confirming them sees every address in full, never a link's words alone.
 */
export function LongText({ text, label = "Show the whole message", plain = false }: { text: string; label?: string; plain?: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 2);
  }, [text, open]);
  return (
    <>
      <p ref={ref} className={"rc-text" + (open ? "" : " clamp")}>
        {plain ? text : <Linked text={text} />}
      </p>
      {(long || open) && (
        <button type="button" className="lnk rc-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : label}
        </button>
      )}
    </>
  );
}

function DateTile({ d }: { d: Date }) {
  return (
    <span className="rc-tile" aria-hidden="true">
      <small>{d.toLocaleDateString(undefined, { weekday: "short" }).toUpperCase()}</small>
      <b>{d.getDate()}</b>
    </span>
  );
}

const size = (bytes: unknown) =>
  typeof bytes !== "number" ? "" : bytes < 1024 ? bytes + " B" : bytes < 1048576 ? Math.round(bytes / 1024) + " KB" : (bytes / 1048576).toFixed(1) + " MB";

export function Files({ value, attachmentHref }: { value: unknown; attachmentHref?: (index: number) => string }) {
  const files = (Array.isArray(value) ? value : value ? [value] : []).map((f) =>
    f && typeof f === "object" ? (f as Rec) : { filename: String(f) },
  );
  if (!files.length) return null;
  return (
    <ul className="rc-files" aria-label="Attachments">
      {files.map((f, i) => (
        <li key={i}>
          <Icon name="clip" />
          <span>
            <b>{str(f.filename) ?? str(f.name) ?? "Unnamed attachment"}</b>
            {(str(f.media_type) || typeof f.size_bytes === "number") && <small>{[str(f.media_type), size(f.size_bytes)].filter(Boolean).join(" · ")}</small>}
          </span>
          {attachmentHref && (
            <a className="lnk" href={attachmentHref(i)} target="_blank" rel="noopener">
              Download to review
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------ cards

const EMAIL_FIELDS = ["from", "sender", "to", "recipients", "cc", "bcc", "received_at", "date", "sent_at", "subject", "snippet", "body_text", "body_html", "attachments"];

/** The message as reading text: the plain body, then the HTML one when it says more. */
function messageOf(r: Rec): { text?: string; formatted?: string } {
  const plain = str(r.body_text);
  const html = str(r.body_html) ? htmlText(r.body_html as string) : undefined;
  if (plain && html && !sameWords(plain, html)) return { text: plain, formatted: html };
  return { text: plain ?? (html || undefined) };
}

function EmailCard({ r, sending, attachmentHref }: { r: Rec; sending?: boolean; attachmentHref?: (index: number) => string }) {
  const from = person(str(r.from) ?? str(r.sender));
  const when = date(r.received_at ?? r.date ?? r.sent_at);
  const to = names(r.to ?? r.recipients);
  const cc = names(r.cc);
  const bcc = names(r.bcc);
  const { text, formatted } = messageOf(r);
  const snippet = str(r.snippet);
  const hasSubject = "subject" in r;
  const who = from.name ?? from.address;
  return (
    <article className="rcard rc-mail" data-record="email">
      {sending ? (
        <div className="rc-head">
          <span className="rc-icon" aria-hidden="true">
            <Icon name="send" />
          </span>
          <span className="rc-who">
            <b>New email</b>
          </span>
        </div>
      ) : (
        (who || when) && (
          <div className="rc-head">
            {/* A sender is an address: an @ on a quiet disc, never a person's island. */}
            {who ? (
              <span className="rc-at" aria-hidden="true">
                <Icon name="at" />
              </span>
            ) : null}
            <span className="rc-who">
              {who && <b>{who}</b>}
              {from.name && from.address && <small>{from.address}</small>}
            </span>
            {when && (
              <time className="rc-when" dateTime={str(r.received_at ?? r.date ?? r.sent_at)}>
                {stamp(when)}
              </time>
            )}
          </div>
        )
      )}
      <Rows
        rows={[
          ["To", to.length ? to.join(", ") : undefined],
          ["Cc", cc.length ? cc.join(", ") : undefined],
          ["Bcc", bcc.length ? bcc.join(", ") : undefined],
        ]}
      />
      {hasSubject && <h3 className="rc-title">{str(r.subject) ?? <span className="rc-none">No subject</span>}</h3>}
      {text ? (
        <LongText text={text} plain={sending} />
      ) : snippet ? (
        <>
          <p className="rc-text"><Linked text={snippet} /></p>
          <small className="rc-note">Preview only. The message itself is not included.</small>
        </>
      ) : "body_text" in r || "body_html" in r ? (
        <small className="rc-note">This email has no message text.</small>
      ) : null}
      {formatted && (
        <div className="rc-alt">
          <small className="rc-note">The formatted version says more:</small>
          <LongText text={formatted} plain={sending} />
        </div>
      )}
      <Files value={r.attachments} attachmentHref={attachmentHref} />
      <Others record={r} drawn={EMAIL_FIELDS} />
      <AllFields record={r} />
    </article>
  );
}

const EVENT_FIELDS = ["title", "summary", "name", "time", "start", "end", "timezone", "status", "location", "attendees", "guests", "description", "notes", "meeting_url", "link"];

/** An event's span: a catalog time object, or separate start and end times. */
function spanOf(r: Rec): { start: Date; end?: Date; allDay: boolean; zone?: string } | undefined {
  const t = r.time as Rec | undefined;
  if (t && typeof t === "object") {
    const zone = str(t.timezone);
    if (t.kind === "all_day") {
      const s = date(t.start_date);
      const e = date(t.end_date);
      if (s) return { start: s, end: e && new Date(e.getTime() - 86_400_000), allDay: true, zone };
    }
    const s = date(t.start);
    if (s) return { start: s, end: date(t.end), allDay: false, zone };
  }
  const s = date(r.start);
  if (s) return { start: s, end: date(r.end), allDay: false, zone: str(r.timezone) };
  return undefined;
}

function spanText(span: NonNullable<ReturnType<typeof spanOf>>) {
  const { start, end, allDay } = span;
  if (allDay) return end && !sameDay(start, end) ? `${dayText(start)} – ${dayText(end)} · All day` : `${dayText(start)} · All day`;
  if (!end) return stamp(start);
  return sameDay(start, end) ? `${dayText(start)} · ${clock(start)} – ${clock(end)}` : `${stamp(start)} – ${stamp(end)}`;
}

function EventCard({ r, adding }: { r: Rec; adding?: boolean }) {
  const span = spanOf(r);
  const title = str(r.title) ?? str(r.summary) ?? str(r.name);
  const status = str(r.status);
  const guests = names(r.attendees ?? r.guests);
  const notes = str(r.description) ?? str(r.notes);
  const link = str(r.meeting_url) ?? str(r.link);
  // The event's own zone, when it differs from the reader's, with its times there.
  const zone = span && !span.allDay && span.zone && span.zone !== viewerZone() ? span.zone : undefined;
  let there: string | undefined;
  if (zone && span) {
    try {
      there = `${zone} · ${clock(span.start, zone)}${span.end ? " – " + clock(span.end, zone) : ""} there`;
    } catch {
      there = zone;
    }
  }
  return (
    <article className="rcard rc-event" data-record="event">
      <div className="rc-head">
        {span ? <DateTile d={span.start} /> : null}
        <div className="rc-who">
          {adding && <small>New event</small>}
          <h3 className="rc-title">{title ?? <span className="rc-none">{"title" in r ? "No title" : "Title not shared"}</span>}</h3>
          {span && <small>{spanText(span)}</small>}
        </div>
        {status && status.toLowerCase() !== "confirmed" && <span className="rc-status">{capital(status)}</span>}
      </div>
      <Rows
        rows={[
          ["Where", str(r.location)],
          ["Guests", guests.length ? guests.join(", ") : undefined],
          ["Link", link],
          ["Time zone", there],
        ]}
      />
      {notes && <LongText text={notes} label="Show all the notes" plain={adding} />}
      <Others record={r} drawn={EVENT_FIELDS} />
      <AllFields record={r} />
    </article>
  );
}

const CONTACT_FIELDS = ["display_name", "name", "email", "email_address", "phone_number", "phone", "handle"];

function ContactCard({ r }: { r: Rec }) {
  const name = str(r.display_name) ?? str(r.name);
  const handle = str(r.handle);
  const email = str(r.email) ?? str(r.email_address);
  return (
    <article className="rcard rc-contact" data-record="contact">
      {(name || handle) && (
        <div className="rc-head">
          <Avatar id={handle ?? name ?? ""} name={name ?? handle ?? ""} />
          <span className="rc-who">
            {name && <b>{name}</b>}
            {handle && <small>@{handle}</small>}
          </span>
        </div>
      )}
      <Rows
        rows={[
          ["Email", email],
          ["Phone", str(r.phone_number) ?? str(r.phone)],
        ]}
      />
      <Others record={r} drawn={CONTACT_FIELDS} />
      <AllFields record={r} />
    </article>
  );
}

const DOCUMENT_FIELDS = ["title", "name", "location", "parent", "folder", "created_at", "created_time", "last_edited_at", "last_edited_time", "updated_at", "modified_at", "content", "blocks_text", "body_text", "text", "body", "markdown", "snippet", "preview", "url", "attachments"];

/** A document; `open` offers "Open in Google Docs" in place of a Google Docs link (the owner's screens). Other links stay a row. */
function DocumentCard({ r, open }: { r: Rec; open: boolean }) {
  const created = date(r.created_at ?? r.created_time);
  const edited = date(r.last_edited_at ?? r.last_edited_time ?? r.updated_at ?? r.modified_at);
  const body = str(r.content) ?? str(r.blocks_text) ?? str(r.body_text) ?? str(r.text) ?? str(r.body) ?? str(r.markdown);
  const preview = str(r.snippet) ?? str(r.preview);
  const dates = [created && "Created " + stamp(created), edited && "Edited " + stamp(edited)].filter(Boolean).join(" · ");
  const place = str(r.location) ?? str(r.parent) ?? str(r.folder);
  return (
    <article className="rcard rc-doc" data-record="document">
      <div className="rc-head">
        <span className="rc-icon" aria-hidden="true">
          <Icon name="notes" />
        </span>
        <div className="rc-who">
          {place && <small>{place}</small>}
          <h3 className="rc-title">{str(r.title) ?? str(r.name) ?? <span className="rc-none">Untitled</span>}</h3>
          {dates && <small>{dates}</small>}
        </div>
      </div>
      {body ? <LongText text={body} label="Show the whole document" /> : preview ? <p className="rc-text"><Linked text={preview} /></p> : null}
      {open && docsHref(r.url) ? (
        <div className="rc-open">
          <OpenInDocs url={r.url} title={str(r.title) ?? str(r.name)} />
        </div>
      ) : (
        <Rows rows={[["Link", str(r.url)]]} />
      )}
      <Files value={r.attachments} />
      <Others record={r} drawn={DOCUMENT_FIELDS} />
      <AllFields record={r} />
    </article>
  );
}

const LOCATION_FIELDS = ["latitude", "longitude", "accuracy_m", "captured_at"];

/** Where the owner's phone was when asked: the coordinates, how close and when. */
function LocationCard({ r }: { r: Rec }) {
  const at = (v: unknown) => (typeof v === "number" ? v.toFixed(5) : str(v));
  const found = date(r.captured_at);
  const accuracy = typeof r.accuracy_m === "number" ? `Within ${num(Math.round(r.accuracy_m))} m` : undefined;
  return (
    <article className="rcard rc-location" data-record="location">
      <div className="rc-head">
        <span className="rc-icon" aria-hidden="true">
          <Icon name="pin" />
        </span>
        <span className="rc-who">
          <b>{[at(r.latitude), at(r.longitude)].filter(Boolean).join(", ") || <span className="rc-none">No position</span>}</b>
          {found && <small>Found {stamp(found)}</small>}
        </span>
      </div>
      <Rows rows={[["Accuracy", accuracy]]} />
      <Others record={r} drawn={LOCATION_FIELDS} />
      <AllFields record={r} />
    </article>
  );
}

/** Busy times: one card, a row per interval, in the reader's time zone. */
function BusyCard({ busy }: { busy: unknown[] }) {
  const spans = busy
    .map((b) => (b && typeof b === "object" ? spanOf(b as Rec) : undefined))
    .filter((s): s is NonNullable<typeof s> => !!s);
  return (
    <article className="rcard rc-busy" data-record="availability">
      <div className="rc-head">
        <span className="rc-who">
          <b>Busy</b>
          <small>{spans.length === 1 ? "1 time, with no details" : `${num(spans.length)} times, with no details`}</small>
        </span>
      </div>
      <ul className="rc-spans">
        {spans.map((s, i) => (
          <li key={i}>
            <DateTile d={s.start} />
            <span>{spanText(s)}</span>
          </li>
        ))}
      </ul>
      <AllFields record={{ busy }} />
    </article>
  );
}

function OtherCard({ r }: { r: Rec }) {
  return (
    <article className="rcard rc-other" data-record="other">
      <Facts record={r} />
    </article>
  );
}

export function RecordCard({ kind, record, openDocs = true }: { kind: RecordKind; record: Rec; openDocs?: boolean }) {
  switch (kind) {
    case "email":
      return <EmailCard r={record} />;
    case "event":
      return <EventCard r={record} />;
    case "availability":
      return Array.isArray(record.busy) ? <BusyCard busy={record.busy} /> : <EventCard r={record} />;
    case "contact":
      return <ContactCard r={record} />;
    case "document":
      return <DocumentCard r={record} open={openDocs} />;
    case "location":
      return <LocationCard r={record} />;
    default:
      return <OtherCard r={record} />;
  }
}

const nouns: Record<RecordKind, [string, string]> = {
  email: ["email", "emails"],
  event: ["event", "events"],
  availability: ["busy time", "busy times"],
  contact: ["contact card", "contact cards"],
  document: ["document", "documents"],
  location: ["location", "locations"],
  other: ["result", "results"],
};

// ------------------------------------------------------------------ content

/**
 * Every value about to be shared, record by record, as its resource. The
 * content is a page of `records` (with `next_cursor`), busy times, or one
 * record's fields (contact details).
 */
export function ReviewContent({
  content,
  template = "",
  setup,
  heading = false,
  openDocs = true,
}: {
  content: Rec;
  template?: string;
  setup?: Setup | null;
  /** Offer "Open in Google Docs" for each document: for its owner, who can always open it. */
  openDocs?: boolean;
  /** Say above the cards that this is exactly what would be shared, and how many; a string replaces the words. */
  heading?: boolean | string;
}) {
  const more = "next_cursor" in content && !!content.next_cursor;
  const rest = Object.fromEntries(Object.entries(content).filter(([k]) => k !== "next_cursor"));
  const lists = Object.entries(rest).filter(([, v]) => Array.isArray(v));
  let records: Rec[] = [];
  let empty = "";
  if (Array.isArray(rest.records)) {
    records = (rest.records as unknown[]).map((r) => (r && typeof r === "object" ? (r as Rec) : { value: r }));
    if (!records.length) empty = "No matching records. Sharing tells them there were none.";
  } else if (Array.isArray(rest.busy) && lists.length === 1) {
    records = (rest.busy as unknown[]).length ? [rest] : [];
    if (!records.length) empty = "No busy times. Sharing tells them there were none.";
  } else if (lists.length === 1 && Object.keys(rest).length === 1) {
    const [key, value] = lists[0]!;
    records = (value as unknown[]).map((r) => (r && typeof r === "object" ? (r as Rec) : { value: r }));
    if (!records.length) empty = `No ${human(key)} to share. Sharing tells them there were none.`;
  } else if (Object.keys(rest).length) {
    // One record's fields, such as contact details.
    records = [rest];
  }
  const kind = recordKind(template, records, setup);
  const count = kind === "availability" ? (Array.isArray(rest.busy) ? (rest.busy as unknown[]).length : records.length) : records.length;
  return (
    <div className="review-content" data-review-results data-kind={kind}>
      {empty ? (
        <p className="rec none">{empty}</p>
      ) : (
        <>
          {heading && records.length > 0 && (
            <p className="rc-count" aria-label={`${typeof heading === "string" ? heading : "What would be shared"}: ${num(count)} ${count === 1 ? nouns[kind][0] : nouns[kind][1]}`}>
              {typeof heading === "string" ? heading : "What would be shared"} <span className="n">{num(count)}</span>
            </p>
          )}
          {records.map((record, i) => (
            <RecordCard key={i} kind={kind} record={record} openDocs={openDocs} />
          ))}
        </>
      )}
      {more ? <p className="rec none">There is more. Each further page comes here for your check.</p> : null}
    </div>
  );
}

const BINDING_LABELS: Record<string, string> = {
  calendars: "Calendar",
  calendar_id: "Calendar",
  calendar: "Calendar",
  send_updates: "Invitation emails",
};
/** A calendar by the name people know it: Google calls your own one "primary". */
export const calendarName = (id: string) => (id === "primary" ? "Main calendar" : id);
const SEND_UPDATES: Record<string, string> = {
  none: "Not sent",
  all: "Sent to guests",
  externalOnly: "Sent to guests outside your organisation",
};

/**
 * An action to confirm, as what it writes: the email it sends or the event it
 * adds, then how it is sent, then every input exactly.
 */
export function ActionContent({
  content,
  bindings,
  template = "",
  setup,
  attachmentHref,
}: {
  content: Rec;
  bindings: Rec;
  template?: string;
  setup?: Setup | null;
  attachmentHref?: (index: number) => string;
}) {
  const kind = recordKind(template, [content], setup);
  const settings: [string, string | undefined][] = Object.entries(bindings)
    .filter(([, v]) => !isEmpty(v))
    .map(([k, v]) => [BINDING_LABELS[k] ?? capital(human(k)), k === "send_updates" ? SEND_UPDATES[String(v)] ?? exact(v) : names(v).map((n) => (k.startsWith("calendar") ? calendarName(n) : n)).join(", ") || exact(v)]);
  const all = { ...content, ...bindings };
  // A change to an event the owner has (D261): what it does, in the request page's words.
  const change = changeLines(template, content);
  if (change)
    return (
      <div className="review-content" data-review-results data-kind="change">
        <div className="xcard">
          <b className="xt">{change.action}</b>
          {change.rows.length > 0 && <Rows rows={change.rows} />}
        </div>
        {settings.length > 0 && (
          <div className="rc-settings">
            <Rows rows={settings} />
          </div>
        )}
      </div>
    );
  if (kind !== "email" && kind !== "event" && kind !== "availability")
    return (
      <div className="review-content" data-review-results data-kind="other">
        <OtherCard r={all} />
      </div>
    );
  return (
    <div className="review-content" data-review-results data-kind={kind}>
      {kind === "email" ? <EmailCard r={content} sending attachmentHref={attachmentHref} /> : <EventCard r={content} adding />}
      {settings.length > 0 && (
        <div className="rc-settings">
          <Rows rows={settings} />
        </div>
      )}
    </div>
  );
}

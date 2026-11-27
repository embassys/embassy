// What a permission or request asks for, at a glance: its limits as chips and
// the parts of the resource it shares as a strip, filled when shared and faint
// when not. It is the request page's whole-resource picture shrunk to a row.
// Everything is derived from the inputs and fields any template has, so a new
// template gets a summary without new code here.
import type { ActionScope, DataWindow, SearchWords, Setup, Template } from "../types";
import { asText, capital, day, fieldLabel, human, paramWindow, sameDay, templateSlug, time, windowText } from "../format";
import { busyOnly, isActionTool, isDocWrite, rangeOf, rangeWords, recipientsOf } from "../plain";
import { actionAnatomy, anatomy, kindOf, roleOf, type Kind, type Role } from "../pages/preview";
import { colorFor } from "./bits";
import { Icon } from "./icons";
import { searchChips, searchSummary } from "./Search";

export interface ScopeOf {
  connector: string;
  template: string;
  /** The template reference, to find every field the template can share. */
  ref?: string;
  effect?: string;
  params: Record<string, unknown>;
  fields: string[];
  window?: DataWindow | null;
  /** Shown only when results or actions wait for someone's check. */
  check?: string;
  /** What a per-action permission covers (a search, a recipient, a time range). */
  scope?: ActionScope | null;
  /** An email search in plain words, when the service could read it. */
  search?: SearchWords | null;
}

type Limit =
  | { type: "people"; icon: string; key: string; values: string[] }
  | { type: "keyword"; icon: string; key: string; values: string[] }
  | { type: "plain"; icon: string; text: string };

const PEOPLE: Record<string, string> = {
  senders: "person", sender: "person", from: "person",
  recipients: "to", to: "to", cc: "cc", attendees: "users", guests: "users",
};
const KEYWORDS: Record<string, string> = {
  subjects: "subject", subject: "subject", keywords: "search", query: "search", title: "title", summary: "title",
};
// Inputs drawn elsewhere: the window has its own chip, and an action's message
// body is what it writes rather than a limit.
const SKIP = new Set(["window", "body_text", "body", "description", "timezone", "end"]);
const PART_ICONS: Partial<Record<Role, string>> = {
  sender: "person", to: "to", cc: "cc", date: "clock", subject: "subject", snippet: "snippet", body: "body",
  attachments: "clip", title: "title", start: "clock", end: "clock", location: "pin", attendees: "users",
  description: "notes", link: "link", status: "status", owner: "person", shared: "users", created: "created",
  comments: "snippet", name: "person", address: "mail", phone: "dot", handle: "person",
};

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x.trim()).map((x) => (x as string).trim());

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * The limits of a permission from one of the per-action tools: its search, its
 * recipients or its time range, from its scope. Its params are only the first
 * call (the first message, the first window read), so they are not its limits.
 */
function actionLimits(s: ScopeOf): Limit[] {
  const params = s.params || {};
  switch (templateSlug(s.ref ?? "")) {
    case "email.query": {
      // In words when the service could read the search: "Emails sent to hello@embassys.ai".
      const summary = searchSummary(s.ref ?? "", s.search);
      if (summary) return [{ type: "plain", icon: "search", text: "Emails " + summary }];
      return typeof params.query === "string" && params.query ? [{ type: "keyword", icon: "search", key: "search", values: [params.query] }] : [];
    }
    case "email.send_to": {
      const to = recipientsOf(s.scope, params);
      return to.length ? [{ type: "people", icon: "to", key: "to", values: to }] : [];
    }
    case "calendar.read":
    case "calendar.write": {
      // Unknown until the scope is loaded: the first window read is narrower than what was approved.
      const range = rangeOf(s.scope);
      return range ? [{ type: "plain", icon: "calendar", text: rangeWords(range) }] : [];
    }
    default:
      return [];
  }
}

/** The kind of item a permission shares; a calendar read without titles shares busy times. */
function kindFor(s: ScopeOf, setup: Setup | null): Kind {
  const offered = templateOf(setup, s.ref)?.returned_fields ?? s.fields;
  return kindOf(s.connector, s.template, offered, busyOnly(s.ref ?? "", s.params, s.scope), s.ref);
}

/** A permission that sends or adds as many as its scope allows, each confirmed, rather than one exact action. */
const scopedAction = (s: ScopeOf) => ["email.send_to", "calendar.write"].includes(templateSlug(s.ref ?? ""));

/**
 * A document change's one limit: the new document's title, or the text it
 * replaces. Its content, text or comment is what it writes, and the
 * document's id is no limit a person reads.
 */
function docLimits(s: ScopeOf): Limit[] {
  const params = s.params || {};
  const slug = templateSlug(s.ref ?? "");
  if (slug === "docs.create" && typeof params.title === "string" && params.title) return [{ type: "keyword", icon: "title", key: "title", values: [params.title] }];
  if (slug === "docs.replace" && typeof params.find === "string" && params.find) return [{ type: "plain", icon: "search", text: `Replaces “${params.find}”` }];
  return [];
}

function limitsOf(s: ScopeOf, setup: Setup | null): Limit[] {
  if (isActionTool(s.ref ?? "")) return actionLimits(s);
  if (isDocWrite(s.ref ?? "")) return docLimits(s);
  const out: Limit[] = [];
  const params = s.params || {};
  for (const [key, value] of Object.entries(params)) {
    if (SKIP.has(key) || value == null || value === "") continue;
    if (PEOPLE[key]) {
      const values = list(value);
      if (values.length) out.push({ type: "people", icon: PEOPLE[key], key, values });
    } else if (KEYWORDS[key]) {
      const values = list(value);
      if (values.length) out.push({ type: "keyword", icon: KEYWORDS[key], key, values });
    } else if (key === "start" && typeof value === "string" && ISO.test(value)) {
      const start = new Date(value);
      const end = typeof params.end === "string" ? new Date(params.end) : null;
      out.push({ type: "plain", icon: "clock", text: `${day(start)}, ${time(start)}${end ? " – " + time(end) : ""}` });
    } else if (key === "location") {
      out.push({ type: "plain", icon: "pin", text: asText(value) });
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out.push({ type: "plain", icon: "dot", text: `${fieldLabel(setup, key, s.connector)}: ${value === true ? "yes" : value === false ? "no" : value}` });
    } else if (Array.isArray(value) && value.length) {
      out.push({ type: "plain", icon: "dot", text: `${capital(human(key))}: ${value.length}` });
    }
  }
  // The window comes last: who and what first, then when.
  const window = paramWindow(params, s.window ?? null);
  if (window && (window.start || window.days)) out.push({ type: "plain", icon: "calendar", text: windowText(window) });
  return out;
}

const templateOf = (setup: Setup | null, ref?: string): Template | undefined =>
  ref ? setup?.catalog.flatMap((c) => c.templates ?? []).find((t) => t.ref === ref) : undefined;

interface Part {
  label: string;
  icon: string;
  shared: boolean;
}

function partsOf(kind: Kind, s: ScopeOf, setup: Setup | null): Part[] {
  const offered = templateOf(setup, s.ref)?.returned_fields ?? s.fields;
  const roles = (fields: string[]) => new Set(fields.map((f) => roleOf(kind, f)).filter(Boolean) as Role[]);
  const available = roles(offered);
  const shared = roles(s.fields);
  return anatomy(kind)
    .filter((p) => p.roles.some((r) => available.has(r)))
    .map((p) => ({ label: p.label, icon: (p.roles[0] && PART_ICONS[p.roles[0]]) || "dot", shared: p.roles.some((r) => shared.has(r)) }));
}

const named = (values: string[]) => (values.length > 1 ? `${values[0]} and ${values.length - 1} more` : values[0]);

function sentence(kind: Kind, limits: Limit[], parts: Part[], action: string, check?: string) {
  const bits = limits.map((l) => (l.type === "plain" ? l.text : named(l.values)));
  const sharedParts = parts.filter((p) => p.shared).map((p) => p.label.toLowerCase());
  const shares = action || (kind === "availability" ? "When you’re busy, no details" : sharedParts.length ? "Shares " + sharedParts.join(", ") : "");
  return [bits.join(", "), shares, check].filter(Boolean).join(". ") + ".";
}

const PEOPLE_WORD: Record<string, string> = {
  senders: "From", sender: "From", from: "From", recipients: "To", to: "To", cc: "Cc", attendees: "With", guests: "With",
};

/**
 * A permission's own limits in one short line, for lists: "From
 * billing@example.test", "“Invoice”", "When you’re busy". At most two.
 */
export function limitLine(scope: ScopeOf, setup: Setup | null) {
  const kind = kindFor(scope, setup);
  const text = limitsOf(scope, setup)
    .slice(0, 2)
    .map((l) => (l.type === "people" ? `${PEOPLE_WORD[l.key] ?? ""} ${named(l.values)}`.trim() : l.type === "keyword" ? `“${named(l.values)}”` : l.text));
  if (text.length) return text.join(" · ");
  const all: Record<Kind, string> = {
    availability: "When you’re busy",
    event: "All calendar events",
    email: "All email",
    document: "All documents",
    contact: "Your contact details",
    location: "Where you are",
    other: "Everything it covers",
  };
  return all[kind];
}

const listed = (values: string[]) =>
  values.length > 4 ? `${values.slice(0, 3).join(", ")} and ${values.length - 3} more` : values.length > 1 ? values.slice(0, -1).join(", ") + " and " + values.at(-1) : values[0];
const quoted = (values: string[]) => values.slice(0, 3).map((v) => `“${v}”`).join(" or ") + (values.length > 3 ? ` or ${values.length - 3} more` : "");

/** A date window in plain words: "Only the last 30 days", "Between Sep 25 and Sep 29". */
export function windowWords(w: DataWindow | null | undefined) {
  if (!w) return "";
  if (w.start && w.end) {
    const end = new Date(new Date(w.end).getTime() - 1);
    return sameDay(new Date(w.start), end) ? `Only ${day(w.start)}` : `Between ${day(w.start)} and ${day(end)}`;
  }
  if (!w.days) return "";
  return w.direction === "future" ? `Only the next ${w.days} days` : w.direction === "around" ? `Only ${w.days} days around today` : `Only the last ${w.days} days`;
}

/**
 * A permission's limits in plain words, one per line, for its own page:
 * "From billing@example.test", "Subject contains “security”", "Between Sep 25
 * and Sep 29". Lists say the same in one short line (limitLine).
 */
export function limitWords(scope: ScopeOf, setup: Setup | null): { icon: string; text: string }[] {
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  return limitsOf(scope, setup).map((l) => {
    if (l.type === "people") return { icon: l.icon === "person" ? "person" : l.icon, text: `${PEOPLE_WORD[l.key] ?? capital(human(l.key)) + ":"} ${listed(l.values)}` };
    if (l.type === "keyword") {
      const key = l.key;
      const words = quoted(l.values);
      if (KEYWORDS[key] === "subject") return { icon: l.icon, text: (mutation ? "Subject " : "Subject contains ") + words };
      if (KEYWORDS[key] === "title") return { icon: l.icon, text: (mutation ? "Titled " : "Title contains ") + words };
      // One approved search, as the requester wrote it.
      if (key === "search") return { icon: l.icon, text: "Matching " + words };
      return { icon: l.icon, text: "Mentions " + words };
    }
    // A per-action permission's range is already in words; its params hold only the first window read.
    if (l.icon === "calendar" && isActionTool(scope.ref ?? "")) return { icon: "calendar", text: l.text };
    if (l.icon === "calendar") return { icon: "calendar", text: windowWords(paramWindow(scope.params || {}, scope.window ?? null)) || l.text };
    if (l.icon === "pin") return { icon: "pin", text: "At " + l.text };
    if (l.icon === "clock") return { icon: "clock", text: "On " + l.text };
    return { icon: l.icon, text: l.text };
  });
}

/**
 * A permission's limit in plain words on one line, for You share by type,
 * where the row no longer sits under its template's name: "From
 * billing@example.test", "Subject contains “offsite”", "When you’re busy",
 * "Calendar events". At most two limits; the dates only when nothing else
 * limits it. An action's own line is what it writes, if anything is fixed.
 */
export function limitSummary(scope: ScopeOf, setup: Setup | null) {
  const kind = kindFor(scope, setup);
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  const words = limitWords(scope, setup);
  const dated = words.filter((w) => w.icon === "calendar").map((w) => w.text);
  let text = words.filter((w) => w.icon !== "calendar").map((w) => w.text).slice(0, 2);
  if (!text.length) text = dated;
  if (mutation) return text.join(" · ");
  if (kind === "availability") return ["When you’re busy", ...text].join(" · ");
  if (text.length) return text.join(" · ");
  const all: Record<Kind, string> = {
    availability: "When you’re busy",
    event: "Calendar events",
    email: "All email",
    document: "All documents",
    contact: "Your contact details",
    location: "Where you are",
    other: "Everything it covers",
  };
  return all[kind];
}

/** The limits and shared parts of one permission or request; the page that lists limits in words leaves out the chips. */
export function Scope({ scope, setup, chips = true }: { scope: ScopeOf; setup: Setup | null; chips?: boolean }) {
  const kind = kindFor(scope, setup);
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  const limits = limitsOf(scope, setup);
  // A search with words draws its top-level rows as chips rather than one line.
  const chipped: Limit[] = searchSummary(scope.ref ?? "", scope.search) && scope.search ? searchChips(scope.search) : limits;
  const shown = chipped.slice(0, 3);
  const hidden = chipped.length - shown.length;
  const parts = mutation ? [] : partsOf(kind, scope, setup);
  const action = mutation
    ? kind === "email"
      ? scopedAction(scope) ? "Sends emails" : "Sends one email"
      : kind === "event" || kind === "availability"
        ? scopedAction(scope) ? "Adds events" : "Adds one event"
        : kind === "document" && isDocWrite(scope.ref ?? "")
          ? "Changes one document"
          : actionAnatomy(kind).length
          ? "Makes one change"
          : "Runs one action"
    : "";
  const sharedCount = parts.filter((p) => p.shared).length;
  return (
    <div className="scope" role="group" aria-label={sentence(kind, limits, parts, action, scope.check)}>
      {chips && shown.length > 0 && (
        <div className="limits" aria-hidden="true">
          {shown.map((l, i) => (
            <div key={i} className={"lim" + (l.type === "keyword" ? " kw" : "")}>
              {l.type === "people" ? (
                <>
                  {l.icon !== "person" && <Icon name={l.icon} />}
                  <div className="dots">
                    {l.values.slice(0, 3).map((v) => (
                      <div key={v} className="dot" style={{ background: colorFor(v) }}>
                        {v.replace(/^[^a-z0-9]*/i, "").charAt(0).toUpperCase()}
                      </div>
                    ))}
                  </div>
                  <div className="tx">{l.values[0]}</div>
                  {l.values.length > 1 && <div className="more">+{l.values.length - 1}</div>}
                </>
              ) : l.type === "keyword" ? (
                <>
                  <Icon name={l.icon} />
                  <div className="tx">{l.values[0]}</div>
                  {l.values.length > 1 && <div className="more">+{l.values.length - 1}</div>}
                </>
              ) : (
                <>
                  {l.icon !== "dot" && <Icon name={l.icon} />}
                  <div className="tx">{l.text}</div>
                </>
              )}
            </div>
          ))}
          {hidden > 0 && <div className="lim more-lim">+{hidden}</div>}
        </div>
      )}
      <div className="parts" aria-hidden="true">
        {mutation ? (
          <div className="act">
            <Icon name={kind === "email" ? "send" : "plus"} />
            {action}
          </div>
        ) : kind === "availability" ? (
          <>
            <div className="pt" title="When">
              <Icon name="clock" />
            </div>
            <div className="cap">When you’re busy, no details</div>
          </>
        ) : parts.length ? (
          <>
            {parts.map((p) => (
              <div key={p.label} className={"pt" + (p.shared ? "" : " off")} title={p.label + (p.shared ? "" : ", not shared")}>
                <Icon name={p.icon} />
              </div>
            ))}
            {sharedCount < parts.length && (
              <div className="cap">
                {sharedCount} of {parts.length} parts
              </div>
            )}
          </>
        ) : (
          <div className="cap">
            {scope.fields.filter((f) => f !== "id").length} details shared
          </div>
        )}
        {scope.check && (
          <div className="check">
            <Icon name="eye" />
            {scope.check}
          </div>
        )}
      </div>
    </div>
  );
}

const WHOLE: Record<Kind, string> = {
  email: "Whole message",
  event: "Whole event",
  availability: "When you’re busy",
  document: "Whole document",
  contact: "All contact details",
  location: "Where you are",
  other: "Everything it covers",
};

const sentenceList = (items: string[]) =>
  items.length > 1 ? items.slice(0, -1).join(", ") + " and " + items.at(-1) : items[0] ?? "";

/**
 * A permission row's first line, the one bold line that identifies it: the
 * address or domain it is limited to ("jo@ferry.example", with "To" before an
 * address it writes to), else its first other limit in words ("Subject
 * contains “offsite”"), else its plain name ("When you’re busy").
 */
export function rowTitle(scope: ScopeOf, setup: Setup | null, fallback: string): { text: string; address: string; word: string; icon: string } {
  const limits = limitsOf(scope, setup);
  const people = limits.find((l) => l.type === "people");
  if (people && people.type === "people") {
    const more = people.values.length - 1;
    const word = PEOPLE_WORD[people.key] ?? "";
    const first = people.values[0] ?? "";
    return { text: first + (more > 0 ? ` and ${more} more` : ""), address: first, word: word === "From" ? "" : word, icon: "" };
  }
  const [word] = limitWords(scope, setup).filter((w) => w.icon !== "calendar");
  if (word) return { text: word.text, address: "", word: "", icon: word.icon === "dot" ? "subject" : word.icon };
  return { text: fallback, address: "", word: "", icon: "" };
}

function sharesWords(kind: Kind, mutation: boolean, scope: ScopeOf, setup: Setup | null) {
  if (mutation && scopedAction(scope)) return kind === "email" ? "Sends emails, each confirmed" : "Adds events, each confirmed";
  if (mutation && isDocWrite(scope.ref ?? "")) return "Changes one document";
  if (mutation) return kind === "email" ? "Sends one email" : kind === "event" || kind === "availability" ? "Adds one event" : "Makes one change";
  if (kind === "availability") return WHOLE.availability;
  const parts = partsOf(kind, scope, setup);
  const shared = parts.filter((p) => p.shared);
  return parts.length && shared.length === parts.length ? WHOLE[kind] : capital(sentenceList(shared.map((p, i) => (i ? p.label.toLowerCase() : p.label))));
}

/** The parts of the item a thumbnail draws, by the roles that fill them. */
const SHAPES: Partial<Record<Kind, Record<string, Role[]>>> = {
  email: { head: ["sender", "to", "cc", "date"], subject: ["subject"], body: ["snippet", "body"], att: ["attachments"] },
  event: { time: ["start", "end"], title: ["title"], where: ["location"], guests: ["attendees"], notes: ["description", "link", "status"] },
  document: { title: ["title"], owner: ["owner", "shared", "created", "date", "location"], body: ["snippet", "body", "comments"], att: ["attachments"] },
};

/**
 * What a permission shares, drawn rather than said: the kind of item, which of
 * its drawn parts cross, and the words for its label ("Attachment names only").
 */
export function sharedShape(scope: ScopeOf, setup: Setup | null): { kind: Kind; on: string[]; words: string } {
  const kind = kindFor(scope, setup);
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  const words = sharesWords(kind, mutation, scope, setup);
  // Busy times draw as one grey block of their own.
  if (kind === "availability") return { kind, on: ["time"], words };
  const drawn: Kind = kind;
  const shape = SHAPES[drawn];
  if (!shape) return { kind: drawn, on: ["all"], words };
  let roles: Set<Role>;
  if (mutation) roles = new Set(actionAnatomy(kind).flatMap((p) => p.roles));
  else roles = new Set(scope.fields.map((f) => roleOf(kind, f)).filter(Boolean) as Role[]);
  const on = Object.entries(shape)
    .filter(([, rs]) => rs.some((r) => roles.has(r)))
    .map(([part]) => part);
  return { kind: drawn, on, words };
}

/**
 * A permission row's second line, what crosses: "Whole message", "Sender,
 * subject and date", "When you’re busy" or what an action writes, then any
 * limit the first line leaves out ("Only the last 30 days").
 */
export function sharesLine(scope: ScopeOf, setup: Setup | null) {
  const kind = kindFor(scope, setup);
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  return [sharesWords(kind, mutation, scope, setup), restLimits(scope, setup)].filter(Boolean).join(" · ");
}

/** The limits a row's first line leaves out (see rowTitle), in words: "Only the last 30 days". */
export function restLimits(scope: ScopeOf, setup: Setup | null) {
  const limits = limitsOf(scope, setup);
  const lead = limits.find((l) => l.type === "people") ?? limits.find((l) => l.icon !== "calendar");
  return limitWords(scope, setup)
    .filter((_, i) => limits[i] !== lead)
    .map((w) => w.text)
    .join(" · ");
}

/** What a permission shares and leaves out, for its own page: two lists in plain words. */
export function includedLists(scope: ScopeOf, setup: Setup | null, attachments: boolean) {
  const kind = kindFor(scope, setup);
  const mutation = scope.effect === "mutation" || templateOf(setup, scope.ref)?.effect === "mutation";
  const included: { icon: string; text: string }[] = limitWords(scope, setup).map((w) => ({ icon: w.icon, text: w.text }));
  const excluded: string[] = [];
  if (mutation) return { included, excluded, kind, mutation };
  if (kind === "availability") {
    included.push({ icon: "clock", text: "When you’re busy" });
    excluded.push("Titles, places, guests and notes");
    return { included, excluded, kind, mutation };
  }
  const parts = partsOf(kind, scope, setup);
  const shared = parts.filter((p) => p.shared);
  if (shared.length) included.push({ icon: "check", text: capital(sentenceList(shared.map((p, i) => (i ? p.label.toLowerCase() : p.label)))) });
  const left = parts.filter((p) => !p.shared).map((p) => p.label);
  if (left.length) excluded.push(capital(sentenceList(left.map((l, i) => (i ? l.toLowerCase() : l)))));
  const people = limitsOf(scope, setup).find((l) => l.type === "people");
  if (people && people.type === "people" && ["senders", "sender", "from"].includes(people.key)) excluded.push("Emails from anyone else");
  if (kind === "email" && parts.some((p) => p.shared && /attach/i.test(p.label)) && !attachments) excluded.push("Attachment files");
  return { included, excluded, kind, mutation };
}

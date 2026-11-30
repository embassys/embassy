// Plain names for templates and what they let an assistant do, used in every
// list. Exact template names stay on the permission and request pages.
import { brand } from "./brand";
import { capabilityOf, connectorLink, countWords, fill, kindDef, wordsOf } from "./catalog";
import { ago, capability, capital, day, dayIn, hourIn, possessive, sameDay, templateConnector, templateSlug, time, when } from "./format";
import type { ActionScope, PermissionRequest, SavedLink, SearchWords, Setup } from "./types";
import { searchSummary } from "./ui/Search";

/**
 * "Emails from certain senders" for email.from@2; the template's own name
 * otherwise. An email search with words names what it finds: "Emails sent to
 * hello@embassys.ai".
 */
export const plainName = (ref: string, fallback: string, search?: SearchWords | null) =>
  templateSlug(ref) === "email.query" && search?.summary ? "Emails " + search.summary : wordsOf(ref).name ?? fallback;

/** A saved link's name without its nickname; "Shared link" when its terms can no longer be read. */
export const savedLinkName = (l: SavedLink) =>
  (l.template ? plainName(l.template, l.template_name ?? "") : l.template_name) || "Shared link";

/** Why a saved link can't be used, in a few words: "Revoked", "Used up", "Ended 6 Oct". */
export function savedLinkEnd(l: SavedLink) {
  switch (l.status) {
    case "revoked":
      return "Revoked";
    case "exhausted":
      return "Used up";
    case "not_yet_valid":
      return "Not started yet";
    case "unavailable":
      return "Unavailable";
    default:
      return "Ended " + day(l.expires_at);
  }
}

/** A document search (`docs.search`): one approved search, and opening any document it found. */
export const isDocSearch = (ref: string) => templateSlug(ref) === "docs.search";

/** One exact change to a document, approved on its own: create, add text, replace text or comment. */
export const isDocWrite = (ref: string) => ["docs.create", "docs.append", "docs.replace", "docs.comment"].includes(templateSlug(ref));

/**
 * Embassy's addition (D261): a change to an event or to emails the owner
 * already has, whose request shows them as they are now.
 */
export const isChange = (ref: string) => ["calendar.update", "email.update"].includes(templateSlug(ref));

/**
 * What a change does and to what, as rows, from the request's own inputs
 * (D261): the contract's preview in the app's words. Null for any other request.
 */
export function changeLines(ref: string, params: Record<string, unknown>): { action: string; rows: [string, string][] } | null {
  const p = params || {};
  const text = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : "");
  const list = (k: string) => (Array.isArray(p[k]) ? (p[k] as unknown[]).map(String) : []);
  const at = (k: string) => (text(k) ? new Date(text(k)).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
  if (templateSlug(ref) === "calendar.update") {
    if (p.delete === true) return { action: "Delete this event", rows: [] };
    const rows: [string, string][] = [];
    if (text("title")) rows.push(["New title", text("title")]);
    if (text("from") && text("to")) rows.push(["New time", `${at("from")} – ${at("to")}${text("timezone") ? ` (${text("timezone")})` : ""}`]);
    if (typeof p.location === "string") rows.push(["Where", text("location") || "Remove the place"]);
    if (typeof p.description === "string") rows.push(["Notes", text("description") || "Remove the notes"]);
    return { action: "Change this event", rows };
  }
  if (templateSlug(ref) === "email.update") {
    const count = list("message_ids").length;
    const what = count === 1 ? "this message" : `these ${count} messages`;
    const action = p.archive === true ? `Archive ${what}` : p.trash === true ? `Move ${what} to the trash` : p.inbox === true ? `Move ${what} to the inbox` : `Change ${what}`;
    const rows: [string, string][] = [];
    if (list("add_labels").length) rows.push(["Add labels", list("add_labels").join(", ")]);
    if (list("remove_labels").length) rows.push(["Remove labels", list("remove_labels").join(", ")]);
    if (typeof p.read === "boolean") rows.push(["Mark", p.read ? "Read" : "Unread"]);
    return { action, rows };
  }
  return null;
}

/** A document's address at its service (the catalog's `link`), for "Open in …"; a write names no title. */
export const docLink = (id: unknown, ref: string, setup?: Setup | null) => connectorLink(templateConnector(ref, setup), id);

/** What approving a document change does, after "Approving lets … assistant": "create this document". */
export function docWriteWords(ref: string) {
  switch (templateSlug(ref)) {
    case "docs.create":
      return "create this document";
    case "docs.append":
      return "add this text to the document";
    case "docs.replace":
      return "replace this text in the document";
    case "docs.comment":
      return "add this comment to the document";
    default:
      return "make this change";
  }
}

/** What a document permission does, after "can": "create a document", "comment on a document". */
export function docAction(ref: string) {
  switch (templateSlug(ref)) {
    case "docs.create":
      return "create a document";
    case "docs.append":
      return "add text to a document";
    case "docs.replace":
      return "replace text in a document";
    case "docs.comment":
      return "comment on a document";
    default:
      return "make a change";
  }
}

/** The one change a document permission makes, for Included: "Create one document". */
export function docChangeLine(ref: string) {
  switch (templateSlug(ref)) {
    case "docs.create":
      return "Create one document";
    case "docs.append":
      return "Add text to one document";
    case "docs.replace":
      return "Replace text in one document";
    case "docs.comment":
      return "Comment on one document";
    default:
      return "Make one change";
  }
}

/**
 * The contracts behind the per-action MCP tools. One approval covers a search,
 * a recipient, a time range or the owner's location rather than one exact
 * call, and the owner chooses how long it lasts: once, until a date or forever.
 */
const ACTION_TOOLS = new Set(["email.query", "email.send_to", "calendar.read", "calendar.write", "location.read"]);
export const isActionTool = (ref: string) => ACTION_TOOLS.has(templateSlug(ref));

/**
 * A contract whose end the owner chooses (once, until a date, forever): the
 * action tools' and Google Docs' (read_doc, write_doc). Only `/v1/grants` says
 * whether such a permission is for one use.
 */
export const ownerChoosesEnd = (ref: string) => isActionTool(ref) || templateSlug(ref).startsWith("docs.");

/** A calendar read approved without titles: busy blocks only, nothing about what they are. */
export const busyOnly = (ref: string, params: Record<string, unknown> | null | undefined, scope?: ActionScope | null) =>
  templateSlug(ref) === "calendar.read" && (scope?.show_titles ?? params?.show_titles) === false;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && !!x.trim());

/** Who a send permission may write to: its scope, else its first message's recipients. */
export const recipientsOf = (scope: ActionScope | null | undefined, params: Record<string, unknown> | null | undefined) => {
  const scoped = strings(scope?.to);
  return scoped.length ? scoped : strings(params?.to);
};

/** The time range a calendar permission covers, when it names one. */
export function rangeOf(scope: ActionScope | null | undefined): { from: Date | null; to: Date | null } | null {
  if (!scope || !("from" in scope) || Array.isArray(scope.to)) return null;
  const at = (s: unknown) => (typeof s === "string" && s ? new Date(s) : null);
  return { from: at(scope.from), to: at(scope.to) };
}

/**
 * Which events a calendar range covers, in plain words: "Events between 10
 * Oct and 9 Dec", "Events on 2 Nov, 10:00 – 11:00", "Events from 10 Oct on",
 * "Events from now until 9 Dec", "Events from now on". It names events, not
 * how long access lasts, which its own row says ("Ends Thu 26 Nov"). In the
 * reader's zone, or in `timeZone` when the range is an event's, named in that
 * zone beside it.
 */
export function rangeWords(range: { from: Date | null; to: Date | null }, timeZone?: string) {
  const { from, to } = range;
  const clock = (d: Date) => hourIn(d, timeZone) + d.getSeconds() / 3600;
  // The last moment of a range's end, so one ending at midnight names the day before.
  const lastDay = (d: Date) => (clock(d) ? d : new Date(d.getTime() - 1));
  const date = (d: Date) => (timeZone ? d.toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone, ...(dayIn(d, timeZone).slice(0, 4) === String(new Date().getFullYear()) ? {} : { year: "numeric" }) }) : day(d));
  const hm = (d: Date) => (timeZone ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone }) : time(d));
  const together = (a: Date, b: Date) => (timeZone ? dayIn(a, timeZone) === dayIn(b, timeZone) : sameDay(a, b));
  if (from && to) {
    const end = lastDay(to);
    if (together(from, end)) return clock(from) || clock(to) ? `Events on ${date(from)}, ${hm(from)} – ${hm(to)}` : `Events on ${date(from)}`;
    return `Events between ${date(from)} and ${date(end)}`;
  }
  if (from) return `Events from ${date(from)} on`;
  if (to) return `Events from now until ${date(lastDay(to))}`;
  return "Events from now on";
}

/** A template that writes (sends an email, adds an event) rather than reads. */
export function isAction(ref: string, setup?: Setup | null) {
  const slug = templateSlug(ref);
  const effect = capabilityOf(ref)?.effect;
  if (effect) return effect === "mutation";
  const t = setup?.catalog.flatMap((c) => c.templates ?? []).find((x) => x.ref === ref || x.slug === slug);
  return t?.effect === "mutation";
}


/**
 * What a request asks, after "asks to": "read your calendar events",
 * "search your email for “Invoice”", "read your emails sent to
 * hello@embassys.ai" (an email search's words). Falls back to the template's name.
 */
export function askText(ref: string, params: Record<string, unknown>, fallback: string, search?: SearchWords | null) {
  const p = params || {};
  const slug = templateSlug(ref);
  if (slug === "email.query" && search?.summary) return "read your emails " + search.summary;
  // A calendar read approved without titles shares busy blocks only.
  if (slug === "calendar.read" && p.show_titles === false) return wordsOf("calendar.availability").asks ?? "see when you’re busy";
  const words = wordsOf(ref);
  return fill(words.asks_detail, p) ?? words.asks ?? fallback.replace(/^./, (c) => c.toLowerCase());
}

/** "Sent 2 hours ago", "Sent yesterday", "Sent Thursday", "Sent 2 Sep". */
export const sentWhen = (s: string) => "Sent " + ago(s);

/** "see when you’re busy" from the other person's side: "see when they’re busy". */
const theirs = (ask: string) =>
  ask
    .replace(/\byour\b/g, "their")
    .replace(/you’re/g, "they’re")
    .replace(/\byou are\b/g, "they are")
    .replace(/\bfor you\b/g, "for them");

/**
 * What your assistant asked, from your side: "read their emails sent to
 * hello@embassys.ai", "see their calendar", "see when they’re busy". A
 * search's summary is its own words, so only the words before it turn around.
 */
export function theirAsk(r: PermissionRequest) {
  const summary = searchSummary(r.template_ref, r.search);
  return summary ? "read their emails " + summary : theirs(askText(r.template_ref, r.params, r.template_name));
}

/** The same with the owner's first name: "read Ann’s emails sent to …", "see when Ben is busy". */
export function namedAsk(r: PermissionRequest, first: string) {
  const summary = searchSummary(r.template_ref, r.search);
  if (summary) return `read ${possessive(first)} emails ${summary}`;
  return theirAsk(r).replace(/\btheir /g, possessive(first) + " ").replace(/they’re|they are/g, first + " is");
}

/** What a result waiting for a check, or an action waiting to be confirmed, is about. */
export function reviewText(ref: string, mutation: boolean) {
  if (!mutation) return "has results for you to check";
  return wordsOf(ref).review ?? "has an action for you to confirm";
}

const count = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/**
 * An account added to someone's permission (`account_added`) or removed from
 * it (`account_removed`), a change rather than a use: "You added
 * alice@work.com to Riley Chen’s permission", "You removed alice@work.com
 * from Riley Chen’s permission". The holder sees "Sam Lee added another
 * account to this permission" or "… removed an account from this permission".
 * A removed account keeps its label here after it is deleted.
 */
export function accountChangeText(
  e: { action: string; account?: string | null; requester?: { display_name: string } | null },
  role: "owner" | "requester" = "owner",
  owner?: string,
) {
  const removed = e.action === "account_removed";
  if (role === "requester")
    return `${owner || "The owner"} ${removed ? "removed an account from" : "added another account to"} this permission`;
  const whose = e.requester?.display_name ? possessive(e.requester.display_name) : "a";
  return `You ${removed ? "removed" : "added"} ${e.account || "an account"} ${removed ? "from" : "to"} ${whose} permission`;
}

/** The quiet line under an account change: what it means for their assistant. */
export function accountChangeNote(e: { action: string }, role: "owner" | "requester" = "owner") {
  const whose = role === "owner" ? "Their" : "Your";
  return e.action === "account_removed"
    ? `${whose} agent can’t read it through this permission any more.`
    : `${whose} agent can read it too, within the same limits.`;
}

/**
 * One use as the rest of a sentence after who used it: "read 11 calendar
 * events", "found no emails", "checked when you’re busy", "sent an email",
 * "was stopped", or "did not go through" when the service failed.
 * The template is the permission's reference, when it is known.
 */
export function usedPhrase(
  e: { action: string; outcome: string; records_returned: number; connector_slug?: string | null },
  template: string | undefined,
  role: "owner" | "requester" = "owner",
) {
  if (e.outcome === "upstream_error") return "did not go through";
  if (e.outcome !== "ok") return "was stopped";
  if (e.action === "account_added") return "gained an account";
  if (e.action === "account_removed") return "lost an account";
  if (e.action === "download") return "downloaded a file";
  const words = template ? wordsOf(template) : {};
  const n = e.records_returned;
  if (e.action === "execute") return countWords(words.done, 1) ?? "ran an action";
  const done = role === "requester" ? words.done_theirs ?? words.done : words.done;
  if (done) return countWords(done, n)!;
  // A use the catalog has no words for: by the kind of account it read.
  const kind = capability(e.connector_slug ?? "");
  const noun = kind === "Documents" ? "document" : kind === "Calendar" ? "calendar event" : kind === "Email" ? "email" : "record";
  if (!n) return noun === "record" ? "found nothing" : `found no ${noun}s`;
  return (kind === "Documents" ? "found " : "read ") + count(n, noun);
}

type Phrase = { mine: string; theirs: string };

/** One permission as a short phrase, for the one line a person's row has. */
function phraseOf(ref: string, connector: string, setup?: Setup | null): Phrase {
  const words = wordsOf(ref);
  if (words.short) return { mine: words.short, theirs: words.short_theirs ?? words.short };
  if (isAction(ref, setup)) return { mine: "acts for you", theirs: "acts for you" };
  const kind = (kindDef(capabilityOf(ref)?.kind)?.display_name ?? capability(connector)).toLowerCase();
  return { mine: kind, theirs: "their " + kind };
}

export const joinAnd = (items: string[]) =>
  items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + " and " + items.at(-1);

const sentenceCase = (s: string) => s.replace(/^./, (c) => c.toUpperCase());

/**
 * What a person sees, or shares with you, in one line: "Email and calendar",
 * "When you’re busy", "Sends email for you", "Their calendar".
 */
export function seesLine(perms: { template: string; connector: string }[], dir: "out" | "in", setup?: Setup | null) {
  const phrases: string[] = [];
  const calendarReads = perms.filter((p) => capability(p.connector) === "Calendar" && !isAction(p.template, setup));
  // Availability alone reads "When you’re busy"; with events it is just calendar.
  const onlyBusy = calendarReads.length > 0 && calendarReads.every((p) => templateSlug(p.template) === "calendar.availability");
  // A stable order whatever order permissions arrive in: email, calendar,
  // documents and anything else, then actions.
  const rank = (p: { template: string; connector: string }) =>
    (isAction(p.template, setup) ? 10 : 0) +
    (["notes.search", "docs.search"].includes(templateSlug(p.template)) ? 2 : ({ Email: 0, Calendar: 1 } as Record<string, number>)[capability(p.connector)] ?? 3);
  for (const p of [...perms].sort((a, b) => rank(a) - rank(b))) {
    let phrase = phraseOf(p.template, p.connector, setup);
    if (templateSlug(p.template) === "calendar.availability" && !onlyBusy) phrase = { mine: "calendar", theirs: "their calendar" };
    const text = dir === "out" ? phrase.mine : phrase.theirs;
    if (!phrases.includes(text)) phrases.push(text);
  }
  // "Their email and their calendar" reads better as "Their email and calendar".
  const shown = dir === "in" ? phrases.map((p, i) => (i > 0 ? p.replace(/^their /, "") : p)) : phrases;
  return sentenceCase(joinAnd(shown));
}

/** The kinds of information shared, for a page's one line: "email or calendar". */
export function kindsText(connectors: string[], joiner = "or") {
  const kinds = [...new Set(connectors.map((c) => capability(c).toLowerCase()))];
  if (!kinds.length) return "information";
  return kinds.length === 1 ? kinds[0] : kinds.slice(0, -1).join(", ") + ` ${joiner} ` + kinds.at(-1);
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
/** "Four" for 4, "12" for 12, as a sentence starts. */
export const countWord = (n: number) => WORDS[n] ?? String(n);

export const longWeekday = (d: Date) => d.toLocaleDateString(undefined, { weekday: "long" });

/** "2 hours ago", "Yesterday", "Thursday", "2 Sep": when someone last used something. */
export const lastUsed = (s: string | number | null | undefined) => capital(ago(s));

/**
 * An assistant's name in lists. Assistants that connect themselves are all
 * created as "Connected agent", and the API has no client name, so the best
 * name is the host of a client ID that is an address ("claude.ai"); the app
 * never fetches that address. Otherwise it is just "Assistant".
 */
export function assistantName(c: { name: string; client_id?: string | null }) {
  if (c.name && c.name !== "Connected agent") return c.name;
  try {
    const url = new URL(c.client_id ?? "");
    if (url.protocol === "https:" || url.protocol === "http:") return url.hostname.replace(/^www\./, "");
  } catch {
    // An opaque client ID, such as one from dynamic registration.
  }
  return "Agent";
}

/** "Decide by 18:00", "Decide by tomorrow 9:00", "Decide by Thu 26 Nov": when a decision is due. */
export const decideBy = (s: string) => "Decide by " + when(s);

/**
 * What became of a request your assistant sent, once it is not waiting.
 * Approval turns the request into a permission under the same id; `live`
 * says whether your assistant can use it now.
 */
export type SentOutcome = { kind: "approved"; grantId: string; live: boolean } | { kind: "denied" | "withdrawn" | "expired" | "gone" };

/**
 * From the error `GET /v1/requests/{id}` answers: an approved request is a 410
 * `request_approved` naming its permission (`details.grant_id`); any other
 * error says only that the request is not waiting.
 */
export function approvedOutcome(e: { status: number; reason?: string; server?: Record<string, unknown> }): SentOutcome {
  const id = e.server?.grant_id;
  if (e.status === 410 && e.reason === "request_approved" && typeof id === "string" && id) return { kind: "approved", grantId: id, live: e.server?.status === "active" };
  return { kind: "gone" };
}

/** A request read on its own: null while it is still waiting, or how it ended. */
export function endedOutcome(r: PermissionRequest, me: string, now = Date.now()): SentOutcome | null {
  if (r.requester.id !== me) return { kind: "gone" };
  if (r.status === "pending") return new Date(r.expires_at).getTime() > now ? null : { kind: "expired" };
  return { kind: r.status };
}

/** The title and line for an ended request; `name` is the other person's first name, when known. */
export function outcomeWords(o: SentOutcome, name?: string): { title: string; line: string } {
  switch (o.kind) {
    case "approved":
      return {
        title: "Approved",
        line: (name ? `${name} approved this.` : "This request was approved.") + (o.live ? " Your agent can now use it." : " Your agent can’t use it now."),
      };
    case "denied":
      return { title: "Declined", line: name ? `${name} declined this.` : "This request was declined." };
    case "withdrawn":
      return { title: "Withdrawn", line: "This request was withdrawn." };
    case "expired":
      return { title: "Expired", line: name ? `${name} didn’t answer in time.` : "This request wasn’t answered in time." };
    default:
      return { title: "No longer waiting", line: "This request is no longer waiting." };
  }
}

const denials: Record<string, string> = {
  param_not_narrowable: "The agent asked for more than this permission allows, such as other dates or another search.",
  // The holder set this assistant to Blocked on the permission (since 2026-10-13).
  assistant_blocked: "You’ve blocked this agent from using this permission.",
  own_agent_blocked: "You’ve blocked this agent from using this permission.",
  credential_missing_scope: "This agent does not have the required access.",
  not_requester: "This permission belongs to a different person.",
  grant_revoked: "The access was ended.",
  grant_expired: "This permission has ended.",
  grant_suspended: "This permission is paused. The account may need reconnecting.",
  grant_not_yet_valid: "This permission has not started yet.",
  grant_not_found: "This permission is no longer available.",
  permission_inactive: "This permission is no longer active.",
  account_inactive: "The account is disconnected or needs reconnecting.",
  credential_inactive: "The agent's connection was revoked.",
  connection_inactive: "The account is disconnected or needs reconnecting.",
  connection_missing_scopes: "The account has not allowed this type of access.",
  connection_not_authorised: "The account has not allowed this type of access.",
  connector_expired: "The account's access period has ended. Its owner needs to remove it and connect it again.",
  connector_not_covered: "This permission does not cover that account.",
  connector_set_empty: "This permission no longer covers any account.",
  permission_exhausted: "This permission has been used the maximum number of times.",
  window_empty: "The requested dates are outside the approved window.",
  window_invalid: "The requested date range is invalid.",
  cursor_invalid: "The saved page has expired. The agent needs to start the read again.",
  cursor_mismatch: "The saved page belongs to a different query.",
  param_invalid: "The agent supplied an invalid filter.",
  rate_limited: "The reading limit was reached. The agent needs to wait before retrying.",
  execution_quota_exceeded: "The usage limit for this permission was reached.",
  reauth_required: "The account needs to be reconnected.",
  link_not_found: "This share link is no longer valid.",
  link_exhausted: "This share link has been used the maximum number of times.",
  integration_disabled: "This server’s admin had turned this service off.",
  provider_contract_changed: "The service changed how it works. {brand} stopped this use until the change is checked; nothing was shared.",
};

/**
 * The service an account is on did not complete the use (the client API's
 * `upstream_error`): nothing about the permission stopped it, so it is never
 * described as one.
 */
const failures: Record<string, string> = {
  temporarily_unavailable: "The service was temporarily unavailable, so this did not go through. The agent can try again.",
  upstream_error: "The service could not complete this. The agent can try again.",
  error: "The service could not complete this. The agent can try again.",
  provider_configuration_error: "This service is not set up correctly on this server. Contact your administrator.",
  response_too_large: "The service’s answer was too large to pass on.",
  invalid_response: "The service gave an answer {brand} could not read.",
};

/** The account or permission could no longer be used (`grant_inactive`). */
const inactive: Record<string, string> = {
  reconnect_required: "The account needs to be reconnected.",
  insufficient_scope: "The account has not allowed this type of access.",
  not_connected: "The account is disconnected or needs reconnecting.",
  review_expired: "Nobody checked this in time.",
};

type Stopped = { outcome: string; denial_reason: string | null | undefined };

/** The use failed at the service, rather than being stopped by the permission or the policy. */
export const failedUpstream = (e: Stopped) => e.outcome === "upstream_error";

/**
 * Why a use did not go through, by its reason, else by its outcome: a
 * failure at the service as one, never as a problem with the permission.
 */
export function denialText(e: Stopped) {
  const code = String(e.denial_reason).split(":")[0] ?? "";
  const text =
    denials[code] ??
    failures[code] ??
    inactive[code] ??
    (failedUpstream(e) ? failures.upstream_error : e.outcome === "grant_inactive" ? denials.permission_inactive : e.outcome === "rate_limited" ? denials.rate_limited : undefined);
  return text ? text.replaceAll("{brand}", brand().name) : "This use could not be completed under the current permission.";
}

/**
 * A write that was sent but whose provider's answer never came or could not
 * be read (D244, status `unknown`): never called done or failed, and never
 * sent again. The Embassys apps' words too.
 */
export const WRITE_UNKNOWN = "Sent, but we couldn’t confirm it went through. Check before trying again.";

/** What a decision that ran a write says: `WRITE_UNKNOWN` when its outcome is not known, else `otherwise`. */
export const decidedWords = (status: string | undefined | null, otherwise: string) =>
  status === "unknown" ? WRITE_UNKNOWN : otherwise;


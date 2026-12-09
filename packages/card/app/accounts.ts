// Which of the owner's accounts a record came from, when a permission covers
// several. Pure functions over tool data; no DOM, so unit tests import it.
import type { SharedRecord } from "./types.ts";

export type AccountChoice = {
  account_id?: string;
  account?: string;
  calendar_id?: string;
  calendar?: string;
  primary?: boolean;
};
export type SkippedAccount = AccountChoice & { reason?: string };

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

// The server tags records it merged from several accounts. A record shown from
// the card's own copy keeps the flattened one beside it, which carries the tag
// too, so either source names the account.
export function recordAccount(record: SharedRecord): { id: string; label: string } | undefined {
  const label = text(record.account) ?? text(record.plain?.account);
  const id = text(record.account_id) ?? text(record.plain?.account_id) ?? label;
  return id ? {id, label: label || "Unnamed account"} : undefined;
}

// Labels appear on rows only when the page mixes accounts. A page drawn from one
// account says so once, under the heading, rather than on every row. Untagged
// pages (a permission for one account) show neither.
export function pageAccounts(records: SharedRecord[] | undefined) {
  const tags = (records || []).map(recordAccount);
  const ids = new Set(tags.filter(Boolean).map(tag => tag!.id));
  const mixed = ids.size > 1;
  const only = ids.size === 1 && tags.every(Boolean) ? tags[0]!.label : undefined;
  return { labels: tags.map(tag => mixed ? tag?.label : undefined), only };
}

// Some granted accounts could not be read while others were. Said calmly, in
// the card's words; a reason code is never shown. Falls back to the server's
// own sentence when the list is missing or malformed.
export function skippedNotice(data: Record<string, unknown> | undefined, owner?: string): string | undefined {
  const skipped = Array.isArray(data?.skipped_accounts)
    ? (data!.skipped_accounts as unknown[]).filter((s): s is SkippedAccount => !!s && typeof s === "object") : [];
  if (!skipped.length) return text(data?.note);
  const names = skipped.map(s => text(s.account) || "one account");
  const reasons = new Set(skipped.map(s => reasonText(s.reason, owner, names.length > 1)));
  // Two accounts left out for different reasons -- one declined, one whose
  // device didn't answer -- are each named with their own.
  const [one, other] = skipped;
  if (reasons.size > 1 && skipped.length === 2 && one && other)
    return `Results from ${names[0]} aren’t included: ${reasonText(one.reason, owner, false)}. `
      + `Results from ${names[1]} aren’t included: ${reasonText(other.reason, owner, false)}. The rest of this page is complete.`;
  const who = names.length > 2 ? `${names[0]} and ${names.length - 1} other accounts` : names.join(" and ");
  const why = reasons.size === 1 ? [...reasons][0] : "they couldn’t be read right now";
  return `Results from ${who} aren’t included: ${why}. The rest of this page is complete.`;
}

function reasonText(reason: string | undefined, owner: string | undefined, plural: boolean) {
  const it = plural ? "they" : "it";
  if (reason === "connection_inactive:needs_reauth" || reason === "reauth_required")
    return `${owner || "the owner"} needs to sign in again`;
  if (reason?.startsWith("connection_") || reason?.startsWith("connector_"))
    return `${plural ? "they aren’t" : "it isn’t"} connected right now`;
  if (reason === "review_rejected") return `${owner || "the owner"} didn’t share ${plural ? "their" : "its"} results`;
  if (reason === "review_expired") return `the review of ${plural ? "their" : "its"} results expired`;
  // A device calendar or location device that didn't answer the silent ask.
  if (reason === "calendar_unavailable" || reason === "location_unavailable")
    return `${plural ? "their devices" : "its device"} didn’t answer in time`;
  return `${it} couldn’t be read right now`;
}

/** Whether the account_required choices include sub-calendars. */
export function hasCalendarChoices(value: Record<string, unknown> | undefined): boolean {
  const accounts = Array.isArray(value?.accounts) ? (value!.accounts as unknown[]) : [];
  return accounts.some(
    (a) =>
      !!a &&
      typeof a === "object" &&
      (text((a as AccountChoice).calendar) !== undefined || text((a as AccountChoice).calendar_id) !== undefined),
  );
}

// A write under a permission that covers several accounts (or calendars) needs one named.
export function accountChoices(value: Record<string, unknown>): string[] {
  const raw = Array.isArray(value.accounts) ? (value.accounts as unknown[]) : [];
  const choices = raw.filter((a): a is AccountChoice => !!a && typeof a === "object");
  const ids = new Set(choices.map((c) => text(c.account_id) || text(c.account)).filter(Boolean));
  const singleAccount = ids.size === 1;
  return choices
    .map((a) => {
      const account = text(a.account) || text(a.account_id);
      const cal = text(a.calendar) || text(a.calendar_id);
      if (cal) {
        const suffix = a.primary ? " (Default)" : "";
        return singleAccount ? `${cal}${suffix}` : `${account ? `${account} — ` : ""}${cal}${suffix}`;
      }
      return account;
    })
    .filter((label): label is string => !!label);
}

export function accountRequiredCopy(code: unknown, owner?: string, value?: Record<string, unknown>): [string, string] {
  if (hasCalendarChoices(value)) {
    return ["Choose a calendar", "You have several calendars available. Your assistant will ask which one to use. Nothing has been added."];
  }
  const whose = owner ? `${owner}’s` : "the owner’s";
  return code === "account_not_granted"
    ? ["Choose an account", `That account isn’t one this permission covers. Your assistant will ask which of ${whose} accounts to use. Nothing has been sent.`]
    : ["Choose an account", `This permission covers several of ${whose} accounts. Your assistant will ask which one to use. Nothing has been sent.`];
}

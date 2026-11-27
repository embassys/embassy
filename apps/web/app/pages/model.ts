// One model behind Your embassies and You use: permissions grouped by
// person and by template, with the state each one is in right now.
import { allAccess, allPages, api, APIError, apiPage, isGuest, query, type Page } from "../api";
import { cached } from "../../start/context";
import { DAY, day, kindOf, num, plural, templateSlug } from "../format";
import { joinAnd, ownerChoosesEnd } from "../plain";
import {
  coveredIds,
  isUse,
  serves,
  viaLink,
  type AccessEntry,
  type AccessGrant,
  type Connection,
  type Grant,
  type PausedReason,
  type PermissionRequest,
  type Person,
  type SavedLink,
  type ShareLink,
  type UserBrief,
} from "../types";

export type Dir = "out" | "in";
export type State = "active" | "ended";

export interface Perm {
  g: AccessGrant;
  state: State;
  ends: Date | null;
  soon: boolean;
  /**
   * Why it can't be answered right now ("reauth_required", "disconnected" or
   * "expired", the account's own end date), or null. Always the owner's
   * account, never something about the person, so it is a note on the
   * permission rather than a status of the person.
   */
  paused: PausedReason | null;
  person: Person;
  /** The first account it covers; every account is in `accounts`. */
  account: Connection | undefined;
  /** Every one of the owner's accounts it covers, in the order reads use them (owner view only). */
  accounts: PermAccount[];
  /**
   * Whether rows name its accounts: when it covers several, or the owner has
   * more than one account of its type. With one Gmail, naming it on every row
   * says nothing.
   */
  namesAccounts: boolean;
  /**
   * One of your own permissions: you are both its owner and its holder, as
   * when one of your assistants asked for your own data. It is listed in both
   * directions, but it is never a person: You use leaves it out of People,
   * and an account's page lists it under Your assistants.
   */
  self: boolean;
}

/** One account a permission covers: its label from the permission, and the account when it is listed. */
export interface PermAccount {
  id: string;
  label: string;
  connection: Connection | undefined;
}

/** Whether the permission covers this account of the owner's. */
export const covers = (p: Perm, connectionId: string) => p.accounts.some((a) => a.id === connectionId);

/**
 * The kinds of account (connector slugs) the owner has more than one of:
 * only then does Activity say which account a use read from.
 */
export function manyAccountKinds(connections: Connection[]): Set<string> {
  const seen = new Set<string>();
  const many = new Set<string>();
  for (const c of connections) {
    if (c.status === "revoked") continue;
    if (seen.has(c.connector_slug)) many.add(c.connector_slug);
    seen.add(c.connector_slug);
  }
  return many;
}

/** "alice@work.com and alice@home.com". */
export const accountsText = (p: Perm) => joinAnd(p.accounts.map((a) => a.label).filter(Boolean));

export interface PersonGroup {
  person: Person;
  name: string;
  perms: Perm[];
  live: Perm[];
  waiting: PermissionRequest[];
  /** For ordering: the latest use, start or request. */
  lastUsed: number;
  /** The latest actual use, or 0 when never used. */
  lastUse: number;
  uses7: number;
  /** Refusals this week, leaving out those of paused access (see stoppedOf). */
  refused7: number;
  nextEnd: number;
}

export interface TemplateGroup {
  slug: string;
  name: string;
  connector: string;
  kind: ReturnType<typeof kindOf>;
  perms: Perm[];
  live: Perm[];
  people: number;
  uses7: number;
  refused7: number;
  nextEnd: number;
  lastUsed: number;
}

export interface DirectionData {
  dir: Dir;
  perms: Perm[];
  people: PersonGroup[];
  templates: TemplateGroup[];
  /** Live share links (the first hundred). */
  links: ShareLink[];
  /** More live links than those loaded. */
  moreLinks: boolean;
  saved: SavedLink[];
  waiting: PermissionRequest[];
  connections: Connection[];
  complete: boolean;
}

/** Ended by status or by its end date; a null `valid_until` never ends. */
export function stateOf(g: AccessGrant): State {
  const ended = g.status === "revoked" || g.status === "expired" || (g.valid_until && new Date(g.valid_until).getTime() <= Date.now());
  return ended ? "ended" : "active";
}

/**
 * When an ended permission ended, in a few words. A revoked one ended the day
 * it was revoked, which the service sends as `revoked_at`; without it the app
 * says only "Ended". Only a permission that ran out says its end date: until
 * 2026-10-08 every ended one showed `valid_until`, so access revoked early
 * read "Ended 9 Oct", a date still to come.
 */
export function endedText(g: AccessGrant): string {
  // A request for longer, once approved, ends the permission it replaced.
  if (g.status === "revoked" && g.revoke_reason === "extended") return "Replaced by a longer one";
  if (g.status === "revoked") return g.revoked_at ? "Ended " + day(g.revoked_at) : "Ended";
  return g.valid_until && new Date(g.valid_until).getTime() <= Date.now() ? "Ended " + day(g.valid_until) : "Ended";
}

/** Why live access can't be answered right now: the owner's account needs signing in again, was disconnected or reached its end date. */
export function pausedOf(g: AccessGrant): PausedReason | null {
  if (stateOf(g) === "ended") return null;
  return g.paused_reason || (g.status === "suspended" ? "reauth_required" : null);
}

/** Refusals this week that count as stopped: those of paused access come from the account, not the person. */
export const stoppedOf = (p: Perm) => (p.paused ? 0 : p.g.refused_7d ?? 0);

const time = (s: string | null | undefined) => (s ? new Date(s).getTime() : 0);

// Moving between the list, a person and a template reuses one load. Any change
// bumps the session version, which is part of the key, so edits show at once.
// Embassy (D40): kept in the app's query cache, which the session's change
// refreshes; the version stays in the signature for the pages that pass it.
/**
 * One direction's permissions, people and links. `guest` leaves out what a
 * guest cannot read; a route loader passes it from the session, since the
 * server renders for many people at once.
 */
export const directionLoad = (dir: Dir, guest = isGuest()) => ({ queryKey: ["direction", dir], queryFn: () => loadDirection(dir, guest) });

export function cachedDirection(dir: Dir, _version: number): Promise<DirectionData> {
  return cached(directionLoad(dir));
}

/** A permission with the state it is in right now. */
export function toPerm(g: AccessGrant, dir: Dir, accounts: Map<string, Connection>): Perm {
  const state = stateOf(g);
  const ends = g.valid_until ? new Date(g.valid_until) : null;
  const labels = new Map((g.accounts ?? []).map((a) => [a.connection_id, a.label]));
  const covered = coveredIds(g).map((id) => {
    const connection = accounts.get(id);
    return { id, label: labels.get(id) || connection?.external_account_label || "", connection };
  });
  let sameType = 0;
  for (const c of accounts.values()) if (serves(c, g.connector, g.template) && c.status !== "revoked") sameType++;
  return {
    g,
    state,
    ends,
    soon: state === "active" && !!ends && ends.getTime() - Date.now() < 7 * DAY,
    paused: pausedOf(g),
    person: dir === "out" ? g.requester : g.owner,
    account: covered.map((a) => a.connection).find(Boolean),
    accounts: covered,
    namesAccounts: covered.length > 1 || (covered.length > 0 && sameType > 1),
    self: g.owner.id === g.requester.id,
  };
}

const personOf = (u: UserBrief): Person => ({ id: u.id, handle: u.handle, display_name: u.display_name, target: "user:" + u.id });

/**
 * One permission read directly (`/v1/grants/{id}`), for a page whose
 * permission is beyond the loaded lists. That response carries no private
 * nickname and no review requirements, so those are left empty.
 */
export async function loadPerm(id: string, dir: Dir, connections: Connection[], me: string): Promise<Perm | null> {
  let g: Grant;
  try {
    g = await api<Grant>("/v1/grants/" + encodeURIComponent(id), "GET", undefined, { expected: [403, 404, 422] });
  } catch (e) {
    if (e instanceof APIError && [403, 404, 422].includes(e.status)) return null;
    throw e;
  }
  // Only in the direction asked for: yours to share, or shared with you.
  if ((dir === "out" ? g.owner.id : g.requester.id) !== me) return null;
  const grant: AccessGrant = {
    grant_id: g.id,
    status: g.status,
    template: g.template_ref,
    template_name: g.template_name,
    connector: g.connector_slug,
    connection_id: g.connection_id ?? null,
    connection_ids: g.connection_ids,
    accounts: g.accounts,
    purpose: g.purpose,
    owner: personOf(g.owner),
    requester: personOf(g.requester),
    nickname: null,
    params: g.params,
    attachment_downloads: !!g.attachment_downloads,
    returned_fields: g.returned_fields,
    data_window: g.data_window,
    valid_from: g.valid_from,
    valid_until: g.valid_until,
    revoked_at: g.revoked_at,
    revoke_reason: g.revoke_reason,
    review_requirements: {},
    last_used_at: g.last_used_at,
    uses_7d: g.uses_7d,
    refused_7d: g.refused_7d,
    paused_reason: g.paused_reason,
    scope: g.scope,
    once: g.once,
    search: g.search,
    assistants: g.assistants,
  };
  return toPerm(grant, dir, new Map(connections.map((c) => [c.id, c])));
}

async function loadDirection(dir: Dir, guest: boolean): Promise<DirectionData> {
  const role = dir === "out" ? "owner" : "requester";
  const [access, waiting, connections, links] = await Promise.all([
    allAccess(role),
    // Up to a thousand, soonest to expire first; an older server sends one page of a hundred.
    allPages<PermissionRequest>("/v1/requests" + query({ role, status: "pending", limit: 100 })),
    // Disconnected accounts too: permissions paused by one still name it.
    dir === "out" ? api<Connection[]>("/v1/connections?include_revoked=true") : Promise.resolve([] as Connection[]),
    // Live links only; the share links page loads ended ones on request. A guest has none.
    dir === "out" && !guest ? apiPage<ShareLink>("/v1/share-links?limit=100") : Promise.resolve({ items: [] as ShareLink[], next: null }),
  ]);
  const accounts = new Map(connections.map((c) => [c.id, c]));
  await withActionScopes(access.grants, role);
  const perms: Perm[] = access.grants.map((g) => toPerm(g, dir, accounts));

  const byPerson = new Map<string, PersonGroup>();
  const group = (person: Person, nickname: string | null) => {
    let p = byPerson.get(person.id);
    if (!p) {
      p = { person, name: nickname || person.display_name, perms: [], live: [], waiting: [], lastUsed: 0, lastUse: 0, uses7: 0, refused7: 0, nextEnd: Infinity };
      byPerson.set(person.id, p);
    }
    return p;
  };
  for (const perm of perms) {
    // Your own permissions are not someone sharing with you: You use shows
    // them under Your accounts, through each account's page.
    if (dir === "in" && perm.self) continue;
    const p = group(perm.person, perm.g.nickname);
    p.perms.push(perm);
    if (perm.state !== "ended") p.live.push(perm);
    p.lastUsed = Math.max(p.lastUsed, time(perm.g.last_used_at), time(perm.g.valid_from));
    p.lastUse = Math.max(p.lastUse, time(perm.g.last_used_at));
    p.uses7 += perm.g.uses_7d ?? 0;
    p.refused7 += stoppedOf(perm);
    if (perm.state === "active" && perm.ends) p.nextEnd = Math.min(p.nextEnd, perm.ends.getTime());
  }
  // Your own assistant asking for your own data waits on you, under Home's
  // Needs you, not on someone else: You use leaves it out, as it does your
  // permissions for yourself.
  const pending = dir === "in" ? waiting.items.filter((r) => r.owner.id !== r.requester.id) : waiting.items;
  for (const r of pending) {
    const other = dir === "out" ? r.requester : r.owner;
    const p = group({ ...other, target: "user:" + other.id }, null);
    p.waiting.push(r);
    p.lastUsed = Math.max(p.lastUsed, time(r.created_at));
  }

  const byTemplate = new Map<string, TemplateGroup>();
  for (const perm of perms) {
    if (dir === "in" && perm.self) continue;
    const slug = templateSlug(perm.g.template);
    let t = byTemplate.get(slug);
    if (!t) {
      t = { slug, name: perm.g.template_name, connector: perm.g.connector, kind: kindOf(perm.g.connector), perms: [], live: [], people: 0, uses7: 0, refused7: 0, nextEnd: Infinity, lastUsed: 0 };
      byTemplate.set(slug, t);
    }
    t.perms.push(perm);
    if (perm.state !== "ended") t.live.push(perm);
    t.uses7 += perm.g.uses_7d ?? 0;
    t.refused7 += stoppedOf(perm);
    t.lastUsed = Math.max(t.lastUsed, time(perm.g.last_used_at));
    if (perm.state === "active" && perm.ends) t.nextEnd = Math.min(t.nextEnd, perm.ends.getTime());
  }
  for (const t of byTemplate.values()) t.people = new Set(t.live.map((p) => p.person.id)).size;

  return {
    dir,
    perms,
    people: [...byPerson.values()],
    templates: [...byTemplate.values()],
    links: links.items,
    moreLinks: !!links.next,
    saved: access.saved,
    waiting: pending,
    connections,
    complete: access.complete,
  };
}

/**
 * `/v1/access` does not say what a per-action permission covers (its search,
 * recipient or range), whether it is for one use, or a search in plain words;
 * `/v1/grants` does. Asked
 * only when such permissions are listed, for the latest hundred, the most the
 * route returns; an older one keeps its plain name in lists and its page reads
 * it on its own.
 */
async function withActionScopes(grants: AccessGrant[], role: "owner" | "requester") {
  if (!grants.some((g) => ownerChoosesEnd(g.template))) return;
  let latest: Grant[];
  try {
    latest = await api<Grant[]>("/v1/grants" + query({ role, limit: 100 }), "GET", undefined, { quiet: true });
  } catch {
    return;
  }
  const byId = new Map(latest.map((g) => [g.id, g]));
  for (const g of grants) {
    const found = byId.get(g.grant_id);
    if (found) Object.assign(g, { scope: found.scope ?? null, once: !!found.once, search: found.search ?? null });
  }
}

/** Most recent first, then by name. */
export function byRecent<T extends { lastUsed: number }>(items: T[], name: (t: T) => string) {
  return [...items].sort((a, b) => b.lastUsed - a.lastUsed || name(a).localeCompare(name(b)));
}

const QUIET_MS = 30 * DAY;
const HOURS_48 = 2 * DAY;

/** Live (paused or not), and not used for a month: last used over 30 days ago, or never since a start over 30 days ago. */
export function isQuiet(p: Perm) {
  if (p.state !== "active") return false;
  const last = time(p.g.last_used_at);
  if (last) return Date.now() - last > QUIET_MS;
  return !!p.g.valid_from && Date.now() - time(p.g.valid_from) > QUIET_MS;
}

export const usedThisWeek = (p: Perm) => (p.g.uses_7d ?? 0) > 0;
export const endsWithin = (p: Perm, ms: number) => p.state === "active" && !!p.ends && p.ends.getTime() - Date.now() < ms;
/** In use and ending within two days: one of the two things drawn in red. */
export const endingInUse = (p: Perm) => usedThisWeek(p) && endsWithin(p, HOURS_48);

/**
 * Where a person sits on You share, by what needs doing first and then by
 * use. Paused access stays in its usual group: a paused account is about your
 * account, not the person.
 */
export type Standing = "needs" | "active" | "quiet" | "ended";

export function standingOf(p: PersonGroup, reviews = 0): Standing {
  if (p.waiting.length || reviews) return "needs";
  if (!p.live.length) return "ended";
  return p.live.every(isQuiet) ? "quiet" : "active";
}

/** One day's uses and refusals. */
export interface DayCount {
  d: Date;
  ok: number;
  refused: number;
}

/** The last seven days of activity. */
export interface Week {
  since: Date;
  /** Per day, oldest first; null when an older server's week is too large to count here. */
  days: DayCount[] | null;
  /** Refusals in the week, when known. */
  refused: number | null;
  /** Of the days' uses, those made through a share link; 0 when unknown. */
  links: number;
  /** An older server's whole week of entries, when it was small enough to load. */
  entries: AccessEntry[] | null;
}

/** Midnight `n - 1` days ago, so `n` days end with today. */
export function daysSince(n: number) {
  const since = new Date(Date.now() - (n - 1) * DAY);
  since.setHours(0, 0, 0, 0);
  return since;
}

const dateKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

interface DaysResponse {
  days: { date: string; allowed: number; refused: number }[];
  allowed: number;
  refused: number;
  people: number;
  /** Allowed uses made through a share link; missing from an older server. */
  through_links?: number;
}

/** False once the server has said it has no daily counts, so an older server is asked only once. */
let daysEndpoint = true;

/**
 * Uses and refusals per day from the server (`/v1/access-log/days`), counted
 * in the browser's time zone, oldest first; null from an older server without
 * it, or when it fails, so the caller counts entries itself.
 */
export async function loadDays(role: "owner" | "requester", n: number, grant?: string): Promise<{ days: DayCount[]; refused: number; links: number } | null> {
  if (!daysEndpoint) return null;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let r: DaysResponse;
  try {
    r = await api<DaysResponse>("/v1/access-log/days" + query({ role, days: n, tz, grant_id: grant }), "GET", undefined, { expected: [404, 405] });
  } catch (e) {
    if (e instanceof APIError && [404, 405].includes(e.status)) daysEndpoint = false;
    return null;
  }
  if (!Array.isArray(r?.days)) return null;
  const counts = new Map(r.days.map((x) => [x.date, x]));
  const since = daysSince(n);
  // Built from the browser's own calendar, so a missing day reads as none.
  const days = Array.from({ length: n }, (_, i) => {
    const d = new Date(since.getFullYear(), since.getMonth(), since.getDate() + i);
    const c = counts.get(dateKey(d));
    return { d, ok: c?.allowed ?? 0, refused: c?.refused ?? 0 };
  });
  return { days, refused: r.refused ?? days.reduce((s, x) => s + x.refused, 0), links: r.through_links ?? 0 };
}

/**
 * One day's heading count, as the week's headline counts: allowed uses as
 * uses, stopped attempts named apart ("2 uses · 1 stopped", "1 stopped"), and
 * "" when the day holds only account changes. A stopped attempt shared
 * nothing, so it is never called a use.
 */
export function dayCount(list: AccessEntry[]): string {
  let ok = 0;
  let stopped = 0;
  for (const e of list) {
    if (!isUse(e)) continue;
    if (e.outcome === "ok") ok++;
    else stopped++;
  }
  return [ok ? plural(ok, "use") : "", stopped ? `${num(stopped)} stopped` : ""].filter(Boolean).join(" · ");
}

/** Entries counted per day over `n` days from `since`, in one pass. */
export function countDays(entries: AccessEntry[], since: Date, n: number): DayCount[] {
  const days = Array.from({ length: n }, (_, i) => ({ d: new Date(since.getFullYear(), since.getMonth(), since.getDate() + i), ok: 0, refused: 0 }));
  const index = new Map(days.map((x, i) => [dateKey(x.d), i]));
  for (const e of entries) {
    // An account added to a permission is a change the owner made, not a use.
    if (!isUse(e)) continue;
    const i = index.get(dateKey(new Date(e.occurred_at)));
    if (i === undefined) continue;
    const day = days[i]!;
    if (e.outcome === "ok") day.ok++;
    else day.refused++;
  }
  return days;
}

// Embassy (D40): kept in the app's query cache, like the permission lists.
export const weekLoad = (role: "owner" | "requester") => ({ queryKey: ["week", role], queryFn: () => loadWeek(role) });

export function cachedWeek(role: "owner" | "requester", _version: number): Promise<Week> {
  return cached(weekLoad(role));
}

async function loadWeek(role: "owner" | "requester"): Promise<Week> {
  const since = daysSince(7);
  const counted = await loadDays(role, 7);
  if (counted) return { since, days: counted.days, refused: counted.refused, links: counted.links, entries: null };
  // An older server: count the week's entries here, up to a thousand; beyond that the bars are left out.
  const entries: AccessEntry[] = [];
  let until: string | undefined;
  let cursor: string | null = null;
  for (let page = 0; page < 5; page++) {
    const r: Page<AccessEntry> = await apiPage<AccessEntry>("/v1/access-log" + query({ role, since: since.toISOString(), until, cursor, limit: 200 }));
    entries.push(...r.items);
    if (r.items.length < 200) {
      const links = entries.filter((e) => isUse(e) && e.outcome === "ok" && viaLink(e) && new Date(e.occurred_at) >= since).length;
      return { since, days: countDays(entries, since, 7), refused: entries.filter((e) => e.outcome !== "ok").length, links, entries };
    }
    // The cursor when the server pages by it, else the oldest time so far.
    cursor = r.next;
    until = cursor ? undefined : r.items.at(-1)!.occurred_at;
  }
  return { since, days: null, refused: null, links: 0, entries: null };
}

/** Uses per day for the last seven days, oldest first, or null when unknown. */
export function weekBars(week: Week) {
  return week.days ? week.days.map((x) => ({ d: x.d, n: x.ok })) : null;
}

/**
 * This week at a glance, for Home and Activity: the uses, how many people's
 * assistants made them, how many came through share links and how many were
 * stopped. Refusals of access paused by the owner's account are not "stopped";
 * the account to sign in to covers them.
 *
 * With the week's daily counts the total is their sum, so it equals the bars:
 * those count every use on each local day, share-link reads included. Without
 * them it falls back to the permissions' rolling seven-day counts, which hold
 * only uses by people.
 */
export function weekTotals(d: DirectionData, week?: Week | null) {
  const days = week?.days;
  return {
    total: days ? days.reduce((n, x) => n + x.ok, 0) : d.perms.reduce((n, p) => n + (p.g.uses_7d ?? 0), 0),
    people: d.people.filter((p) => p.uses7 > 0).length,
    links: days ? (week?.links ?? 0) : 0,
    stopped: d.perms.reduce((n, p) => n + stoppedOf(p), 0),
  };
}

/**
 * "6 through share links" for your data, "6 through saved links" for what
 * others share with you, or "" when none were: the week's uses made by holding
 * a link rather than by a person's assistant.
 */
export function throughLinks(links: number, role: "owner" | "requester") {
  return links > 0 ? `${num(links)} through ${role === "owner" ? "share" : "saved"} ${links === 1 ? "link" : "links"}` : "";
}

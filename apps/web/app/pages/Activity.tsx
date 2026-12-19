// Activity (D173): every use, newest first, grouped by day, of your data or of
// what others share with you. Chips keep only what was stopped or one kind of
// data, and Find a person keeps one person's uses. It never holds the data
// itself. Until 2026-10-30 the page opened on a summary of the week, with
// every use a page of its own.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { apiPage, query, withCursor } from "../api";
import { brand } from "../brand";
import { DAY, capability, firstName, kindIcon, num, sameDay, time } from "../format";
import { accountChangeNote, accountChangeText, assistantName, denialText, failedUpstream, longWeekday, plainName, usedPhrase, yourAgentName } from "../plain";
import { Link, navigate, paths, useLocation, useSearchParam } from "../router";
import { credentialsLoad, useQueryLoad } from "../../start/queries";
import { useGuest, useReady } from "../session";
import { isAccountChange, isUse, viaLink, type AccessEntry, type Credential } from "../types";
import { Avatar, Empty, Loading, Notice } from "../ui/bits";
import { Icon } from "../ui/icons";
import { ListFilter, matchesAny, useDebounced } from "../ui/lists";
import { limitSummary } from "../ui/Scope";
import { PageTitle } from "../ui/title";
import { Split, useWide } from "../ui/split";
import { ActivityEntryPage } from "./ActivityEntry";
import { dayCount, directionLoad, type DirectionData } from "./model";
import { scopeOf } from "./rows";

export type Role = "owner" | "requester";

const PAGE = 100;

/** Pages of uses, newest first, and how to ask for the next: a cursor, or (from an older server) the oldest time. */
interface Uses {
  rows: AccessEntry[];
  /** The server's `X-Next-Cursor`, when it pages by cursor. */
  cursor: string | null;
  /** Whether an older page may exist. */
  more: boolean;
}

/** Embassy (D40): the first page of uses, as a query the route loads first. */
export const usesLoad = (path: string) => ({
  queryKey: ["access-log", path],
  queryFn: async (): Promise<Uses> => {
    const r = await apiPage<AccessEntry>(path);
    return { rows: r.items, cursor: r.next, more: !!r.next || r.items.length === PAGE };
  },
});

/** The first page's address: one account is asked of the service, a sign-in's several and an agent are kept here. */
export function usesPath(role: Role, f: { person?: string; grant?: string; account?: string } = {}) {
  const accounts = f.account ? f.account.split(",") : [];
  return "/v1/access-log" + query({ role, limit: PAGE, counterpart: f.person, grant_id: f.grant, connection_id: role === "owner" && accounts.length === 1 ? accounts[0] : undefined });
}

/** The kind of data a use read or wrote, one chip each. */
const kindOf = (e: AccessEntry) => (e.connector_slug ? capability(e.connector_slug) : "");
const ORDER = ["Calendar", "Email", "Location", "Documents", "Files", "Contact details"];

/** What the list beside a use shares with the pane: the first use shown, opened on a wide screen until you choose one. */
const FirstUse = createContext<{ first: AccessEntry | null; role: Role }>({ first: null, role: "owner" });

/** The list's own address (its side and filters), kept while a use is open beside it. */
let listSearch = "";

/**
 * Activity beside a use (D254): on a wide screen, the list and the use you
 * chose side by side, the newest until you choose; narrower, one or the other
 * at the same addresses as before. The list keeps its filters, chips and older
 * pages while uses open beside it.
 */
export function ActivitySplit({ selected, children }: { selected?: string; children: ReactNode }) {
  const { search } = useLocation();
  const [first, setFirst] = useState<AccessEntry | null>(null);
  const roleOf = (q: string): Role => (new URLSearchParams(q).get("role") === "requester" ? "requester" : "owner");
  if (!selected) listSearch = search;
  // A use from elsewhere (a person's page, Home's week) opens beside its own side's list.
  const role = roleOf(search);
  const list = selected ? (roleOf(listSearch) === role ? listSearch : role === "requester" ? "?role=requester" : "") : undefined;
  const value = useMemo(() => ({ first, role }), [first, role]);
  return (
    <Split
      className="activity-split"
      chosen={!!selected}
      list={<ActivityPage list={list} chosen={selected} onFirst={setFirst} />}
      item={<FirstUse.Provider value={value}>{children}</FirstUse.Provider>}
    />
  );
}

/** Beside the list with no use chosen: the newest on a wide screen, or a word on what opens here. */
export function FirstUsePane() {
  const wide = useWide();
  const { first, role } = useContext(FirstUse);
  if (!wide || !first) return <Empty title="Choose a use" icon="pulse">Who used what, when and under which permission.</Empty>;
  return <ActivityEntryPage key={first.trace_id} trace={first.trace_id} use={{ role, grant: first.grant_id, at: first.occurred_at }} />;
}

/** Activity: from its own address, or (`list`) from the address kept while a use is open beside it. */
export function ActivityPage({ list, chosen, onFirst }: { list?: string; chosen?: string; onFirst?: (e: AccessEntry | null) => void } = {}) {
  const [roleHere, setRoleHere] = useSearchParam("role", "owner");
  const [personHere] = useSearchParam("person", "");
  const [grantHere] = useSearchParam("grant", "");
  // An account's uses (owner), from a connector's page, or one agent's (requester), from its page.
  const [accountHere] = useSearchParam("account", "");
  const [agentHere] = useSearchParam("agent", "");
  const kept = list === undefined ? null : new URLSearchParams(list);
  const [role, person, grant, account, agent] = kept
    ? [kept.get("role") ?? "owner", kept.get("person") ?? "", kept.get("grant") ?? "", kept.get("account") ?? "", kept.get("agent") ?? ""]
    : [roleHere, personHere, grantHere, accountHere, agentHere];
  // Beside a use, the other side's list is Activity's own address again.
  const setRole = (v: string) => (kept ? navigate(paths.activity() + (v === "requester" ? "?role=requester" : "")) : setRoleHere(v));
  // A guest's activity is only of their data: their agent needs an account.
  const guest = useGuest();
  const r: Role = role === "requester" && !guest ? "requester" : "owner";
  return (
    <div className="narrow wide activity act2">
      <PageTitle kind="activity" title="Activity">
        <p className="lede-line">
          {r === "owner"
            ? "Who used what you share, and when. It never shows the emails or events themselves."
            : "What your agents used of what others share with you. It never shows the emails or events themselves."}
        </p>
      </PageTitle>
      {!guest && (
        <div className="act-tools">
          <div className="seg view-seg" role="group" aria-label="Whose activity">
            <button type="button" aria-pressed={r === "owner"} onClick={() => setRole("owner")}>
              Your data
            </button>
            <button type="button" aria-pressed={r === "requester"} onClick={() => setRole("requester")}>
              Theirs
            </button>
          </div>
        </div>
      )}
      <EveryUse key={[r, person, grant, account, agent].join(" ")} role={r} person={person} grant={grant} account={account} agent={agent} chosen={chosen} onFirst={onFirst} />
    </div>
  );
}

/** Every use, grouped by day, with the chips and Find a person; Show older loads the next page. */
function EveryUse({ role, person, grant, account, agent, chosen, onFirst }: { role: Role; person: string; grant: string; account: string; agent: string; chosen?: string; onFirst?: (e: AccessEntry | null) => void }) {
  const guest = useGuest();
  const dir = role === "owner" ? "out" : "in";
  // Embassy (D40): what the route loaded, from the query cache.
  const perms = useQueryLoad(directionLoad(dir));
  const credentials = useQueryLoad(credentialsLoad(guest));
  const path = usesPath(role, { person, grant, account });
  const first = useQueryLoad(usesLoad(path));
  const [older, setOlder] = useState<{ from: Uses; uses: Uses } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");
  const needle = useDebounced(q.trim().toLowerCase());
  const wide = useWide() && !!onFirst;
  // A new first page (a change elsewhere) starts again from it.
  const uses = older && older.from === first.data ? older.uses : first.data;
  const all = useMemo(() => {
    const accounts = account ? account.split(",") : [];
    return (uses?.rows ?? []).filter((e) => (accounts.length < 2 || accounts.includes(e.connection_id ?? "")) && (!agent || e.credential_id === agent));
  }, [uses, account, agent]);
  const loadMore = async () => {
    if (!uses || !first.data || busy) return;
    setBusy(true);
    try {
      // The cursor when the server sends one; otherwise page back by the oldest time.
      const r = await apiPage<AccessEntry>(uses.cursor ? withCursor(path, uses.cursor) : path + "&" + query({ until: uses.rows.at(-1)?.occurred_at }).slice(1));
      setOlder({ from: first.data, uses: { rows: [...uses.rows, ...r.items], cursor: r.next, more: !!r.next || (!uses.cursor && r.items.length === PAGE) } });
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const { me } = useReady();
  const ctx = useMemo(() => contextOf(perms.data, credentials.data, me.id), [perms.data, credentials.data, me.id]);
  const stopped = all.filter((e) => isUse(e) && e.outcome !== "ok").length;
  const kinds = useMemo(() => [...new Set(all.map(kindOf).filter(Boolean))].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99)), [all]);
  const rows = all.filter(
    (e) => (!kind || (kind === "stopped" ? isUse(e) && e.outcome !== "ok" : kindOf(e) === kind)) && (!needle || matchesAny(needle, whoOf(e, role, ctx).name)),
  );
  // The newest use shown, for the pane beside the list; a change to an account opens its permission instead.
  const newest = rows.find((e) => !isAccountChange(e)) ?? null;
  useEffect(() => onFirst?.(newest), [newest?.trace_id, newest?.grant_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = chosen ?? (wide ? newest?.trace_id : undefined);
  // Grouped by day in one pass; each page adds to the end.
  const days = new Map<string, AccessEntry[]>();
  for (const e of rows) {
    const key = new Date(e.occurred_at).toDateString();
    const list = days.get(key);
    if (list) list.push(e);
    else days.set(key, [e]);
  }
  const label = (d: Date) => (sameDay(d, new Date()) ? "Today" : sameDay(d, new Date(Date.now() - DAY)) ? "Yesterday" : longWeekday(d) + " " + d.toLocaleDateString(undefined, { day: "numeric", month: "short" }));
  const filtered = person || grant || account || agent;
  const filterName = filterOf({ person, grant, account, agent }, perms.data, credentials.data);
  return (
    <>
      {filtered ? (
        // One chip naming what is shown; its ✕ shows everything again.
        <div className="ychips act-filter">
          <Link className="ychip on" to={paths.activity() + (role === "requester" ? "?role=requester" : "")} aria-label={"Showing " + filterName + ". Show everything"} data-filter>
            {filterName}
            <Icon name="cross" />
          </Link>
        </div>
      ) : null}
      {(all.length > 0 || needle) && (
        <div className="act-chips">
          <div className="ychips" role="group" aria-label="Show">
            {(stopped > 0 || kinds.length > 1) && (
              <button type="button" className="ychip" aria-pressed={!kind} onClick={() => setKind("")}>
                All
              </button>
            )}
            {stopped > 0 && (
              <button type="button" className="ychip stop" aria-pressed={kind === "stopped"} onClick={() => setKind(kind === "stopped" ? "" : "stopped")} data-chip-stopped>
                Stopped <span className="n">{num(stopped)}</span>
              </button>
            )}
            {kinds.length > 1 &&
              kinds.map((k) => (
                <button key={k} type="button" className="ychip" aria-pressed={kind === k} onClick={() => setKind(kind === k ? "" : k)}>
                  <Icon name={kindIcon(all.find((e) => kindOf(e) === k)?.connector_slug)} />
                  {k}
                </button>
              ))}
          </div>
          {!filtered && <ListFilter label="Find a person" value={q} onChange={setQ} />}
        </div>
      )}
      {!first.data ? (
        first.error ? <Notice tone="error">{first.error}</Notice> : <Loading />
      ) : rows.length ? (
        [...days].map(([key, list]) => (
          <section className="hsec day-sec" key={key} aria-label={label(new Date(key))}>
            <h2>
              {/* Uses and stopped attempts apart; an account added to or removed from a permission is listed but not counted. */}
              {label(new Date(key))} {dayCount(list) && <span className="c" data-day-count>{dayCount(list)}</span>}
            </h2>
            <div className="slist hcard uses2">
              {list.map((e, i) => (
                <UseRow key={e.trace_id + i} e={e} role={role} ctx={ctx} on={!!open && e.trace_id === open && !isAccountChange(e)} />
              ))}
            </div>
          </section>
        ))
      ) : all.length || needle ? (
        <Empty title="Nothing matches">Try another person or chip, or show older uses.</Empty>
      ) : (
        <Empty title="No activity yet" icon="pulse">
          {role === "owner" ? "When someone’s agent uses what you share, you’ll see who, when and how much." : "When one of your agents uses what someone shares with you, it shows here."}
        </Empty>
      )}
      {uses?.more && (
        <div className="more-lnk">
          <button type="button" className="lnk" onClick={loadMore} disabled={busy}>
            Show older
          </button>
          {error && <p className="form-error">{error}</p>}
        </div>
      )}
    </>
  );
}

/** What a use's row and its page need to name people: each permission's person and terms, the share links, your agents. */
export interface UseContext {
  perms: Map<string, DirectionData["perms"][number]>;
  links: DirectionData["links"];
  agents: Map<string, Credential>;
  many: Set<string>;
  /** Who is signed in: a use by their own agent on their own data is named by the agent. */
  me?: string;
}

/** What a filtered list shows, by name: a permission, a person, an account or an agent. */
function filterOf(f: { person: string; grant: string; account: string; agent: string }, d: DirectionData | undefined, credentials: Credential[] | undefined) {
  if (f.grant) {
    const p = d?.perms.find((x) => x.g.grant_id === f.grant);
    if (!p) return "One permission";
    const name = plainName(p.g.template, p.g.template_name, p.g.search);
    return p.self ? name : `${name} · ${firstName(p.person.display_name)}`;
  }
  if (f.person) return d?.perms.find((x) => x.person.id === f.person)?.person.display_name ?? "One person";
  if (f.account) {
    const ids = f.account.split(",");
    const c = d?.connections.find((x) => ids.includes(x.id));
    return c?.external_account_label || "One account";
  }
  const agent = credentials?.find((c) => c.id === f.agent);
  return agent ? assistantName(agent) : "One agent";
}

export function contextOf(d: DirectionData | undefined, credentials: Credential[] | undefined, me?: string): UseContext {
  const kinds = new Map<string, number>();
  for (const c of d?.connections ?? []) kinds.set(c.connector_slug, (kinds.get(c.connector_slug) ?? 0) + 1);
  return {
    perms: new Map((d?.perms ?? []).map((p) => [p.g.grant_id, p])),
    links: d?.links ?? [],
    agents: new Map((credentials ?? []).map((c) => [c.id, c])),
    many: new Set([...kinds].filter(([, n]) => n > 1).map(([k]) => k)),
    me,
  };
}

/**
 * Who a use is about: on your data, the person whose agent used it (or a
 * link's holder, named by the link while it is live, D161), or your own agent
 * by its name; on what you used, the agent of yours that asked, and the
 * person who shares it.
 */
export function whoOf(e: AccessEntry, role: Role, ctx: UseContext): { name: string; id: string; other?: string } {
  const perm = ctx.perms.get(e.grant_id);
  // Your agent by its credential, the one the use names ("ChatGPT").
  const agent = yourAgentName(e.credential_id ? ctx.agents.get(e.credential_id) : undefined);
  if (role === "requester") return { name: agent, id: perm?.person.id ?? e.grant_id, other: perm && !perm.self ? perm.person.display_name : undefined };
  // Your own agent on your own data, also when its permission is not among those loaded.
  const mine = perm?.self || (!!ctx.me && !viaLink(e) && e.requester?.id === ctx.me);
  if (mine) return { name: agent, id: perm?.person.id ?? ctx.me! };
  if (e.requester?.display_name) return { name: e.requester.display_name, id: e.requester.id ?? e.grant_id };
  if (viaLink(e)) {
    const label = e.share_link_id ? ctx.links.find((l) => l.id === e.share_link_id)?.label : null;
    return { name: label ? `Someone with your link “${label}”` : "Someone with a share link", id: e.share_link_id ?? e.grant_id };
  }
  return { name: "An agent", id: e.grant_id };
}

/** The line under a use: why it was stopped, or what it was under and from where. */
export function detailOf(e: AccessEntry, role: Role, ctx: UseContext, setup: ReturnType<typeof useReady>["setup"]) {
  if (isAccountChange(e)) return accountChangeNote(e, role);
  if (e.outcome !== "ok") return denialText(e) + " Nothing was shared.";
  const perm = ctx.perms.get(e.grant_id);
  const limit = perm ? limitSummary(scopeOf(perm.g, role === "owner" ? "out" : "in"), setup) : "";
  const from = role === "requester" ? whoOf(e, role, ctx).other : undefined;
  // Which of your accounts it read, when you have more than one of its kind.
  const acct = role === "owner" && e.account && ctx.many.has(e.connector_slug ?? "") ? e.account : "";
  return [from ? "From " + from : "", limit, acct].filter(Boolean).join(" · ");
}

/** One use: when, who, what they did and under what, and the kind of data at the right; a stopped one in amber. */
function UseRow({ e, role, ctx, on }: { e: AccessEntry; role: Role; ctx: UseContext; on: boolean }) {
  const { setup } = useReady();
  const at = new Date(e.occurred_at);
  const change = isAccountChange(e);
  const stopped = !change && e.outcome !== "ok";
  const who = whoOf(e, role, ctx);
  const perm = ctx.perms.get(e.grant_id);
  const sentence = change
    ? accountChangeText(e, role, perm?.person.display_name)
    : usedPhrase(e, perm?.g.template, role);
  const detail = detailOf(e, role, ctx, setup);
  return (
    <Link
      className={"hrow use2" + (stopped ? " stopped" : "") + (on ? " on" : "")}
      aria-current={on ? "true" : undefined}
      to={change ? paths.permission(role === "owner" ? "out" : "in", e.grant_id) : paths.entry(role, e)}
      data-outcome={change ? e.action : e.outcome === "ok" ? "ok" : "stopped"}
    >
      <span className="hwhen">{time(at)}</span>
      {stopped ? (
        <span className="lead soft amb" aria-hidden="true">
          <Icon name="alert" />
        </span>
      ) : (
        <span className="face">
          <Avatar id={who.id} name={role === "requester" ? who.other ?? who.name : who.name} />
        </span>
      )}
      <span className="t">
        <span className="t1">
          {change ? (
            sentence
          ) : (
            <>
              <b>{who.name}</b> {stopped && failedUpstream(e) ? "did not go through" : sentence}
            </>
          )}
        </span>
        {/* On a phone the time leads line 2 instead of taking a column of its own. */}
        <span className="t2">
          <span className="tw">
            {time(at)}
            {detail || e.auto_approval ? " · " : ""}
          </span>
          {e.auto_approval ? `Approved by ${brand().name}${detail ? " · " + detail : ""}` : detail}
        </span>
      </span>
      {!stopped && !change && e.connector_slug && (
        <span className="hkind" aria-hidden="true">
          <Icon name={kindIcon(e.connector_slug)} />
        </span>
      )}
    </Link>
  );
}

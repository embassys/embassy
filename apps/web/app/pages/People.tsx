// People (D184): everyone you share with, either way, in one list. A row is
// the person, then a line for what you share with them and a line for what
// they share with you, each led by its words ("You share", "They share") and
// holding an icon tile per kind of data (2026-11-22). Only a state needs
// words, in a chip with the kind's icon: "Asks" when they ask for yours,
// "Asked" when you asked for theirs, "Ends Tue" when it ends within two days;
// a pen marks a kind that acts for you. A side with nothing live or asked for
// has no line, and someone with nothing left either way waits behind one row
// at the foot ("2 people you no longer share with"). A to Z like a contact
// list, or by latest use; a switch shows one side, and the search finds a
// person or a kind.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { capability, DAY, kindIcon, plural } from "../format";
import { isAction, joinAnd, seesLine } from "../plain";
import { Link, paths, useSearchParam } from "../router";
import { useQueryLoad } from "../../start/queries";
import { useGuest, useReady } from "../session";
import type { PermissionRequest } from "../types";
import { Avatar, Empty, Loading, Notice } from "../ui/bits";
import { Icon } from "../ui/icons";
import { ListFilter, matchesAny, ShowMore, STEP, useDebounced, useShown } from "../ui/lists";
import { PageTitle } from "../ui/title";
import { covers, directionLoad, endsWithin, type Perm, type PersonGroup } from "./model";

/** The kind of data a permission or request is for: one tile each. */
export const resourceOf = (p: Perm) => kindName(p.g.template, p.g.connector);
const kindName = (template: string, connector: string) => (template.startsWith("notes.") ? "Documents" : capability(connector));
const ORDER = ["Calendar", "Email", "Location", "Documents", "Files", "Contact details", "Data"];
const rank = (k: string) => ORDER.indexOf(k) + 1 || 99;
/** Tiles on one line before the rest are counted ("+3"). */
const TILES = 6;

type Side = "yours" | "theirs";

export interface Tile {
  kind: string;
  icon: string;
  /** Asked for and not answered: by them on yours, by you on theirs. */
  ask?: PermissionRequest;
  /** The earliest end within two days, said on its chip ("Ends Tue"). */
  soon?: Date;
  acts?: boolean;
}

/**
 * One tile per kind still asked for, then one per kind of live permission,
 * with when one of them ends, if within two days, and whether one acts.
 * Nothing live or asked for, no tiles: that side has no line.
 */
export function tilesOf(group: PersonGroup | undefined, setup: Parameters<typeof isAction>[1], account = ""): Tile[] {
  if (!group) return [];
  const byKind = new Map<string, Tile>();
  for (const p of group.live) {
    if (account && !covers(p, account)) continue;
    const kind = resourceOf(p);
    const t = byKind.get(kind) ?? { kind, icon: kindIcon(p.g.connector) };
    if (endsWithin(p, 2 * DAY) && p.ends && (!t.soon || p.ends < t.soon)) t.soon = p.ends;
    if (isAction(p.g.template, setup)) t.acts = true;
    byKind.set(kind, t);
  }
  const asks = new Map<string, Tile>();
  if (!account)
    for (const r of group.waiting) {
      const kind = kindName(r.template_ref, r.connector_slug);
      if (!asks.has(kind)) asks.set(kind, { kind, icon: kindIcon(r.connector_slug), ask: r });
    }
  const byOrder = (a: Tile, b: Tile) => rank(a.kind) - rank(b.kind) || a.kind.localeCompare(b.kind);
  // What needs a look first, so a long line never hides it behind "+3".
  return [...[...asks.values()].sort(byOrder), ...[...byKind.values()].sort((a, b) => Number(!!b.soon) - Number(!!a.soon) || byOrder(a, b))];
}

/** Short weekday, as on a chip: "Ends Tue". */
const shortDay = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short" });

/** The tile's state in words, for screen readers and as its tooltip. */
function tileWords(t: Tile, side: Side) {
  if (t.ask) return `${t.kind}, ${side === "yours" ? "they ask for it" : "you asked for it"}`;
  return t.kind + (t.soon ? `, ends ${shortDay(t.soon)}` : "") + (t.acts ? ", acts for you" : "");
}

/**
 * A side's tiles: an icon each, or a chip with the icon and the state's word
 * when it has one. What was asked for opens its request, above the row's link.
 */
function Tiles({ tiles, side }: { tiles: Tile[]; side: Side }) {
  const shown = tiles.length > TILES ? tiles.slice(0, TILES - 1) : tiles;
  return (
    <>
      {shown.map((t) => {
        const words = tileWords(t, side);
        const pen = t.acts && (
          <span className="pen">
            <Icon name="pen" />
          </span>
        );
        if (t.ask)
          return (
            <Link key={"ask " + t.kind} className={"pp-chip " + (side === "yours" ? "asks" : "asked")} to={side === "yours" ? paths.request(t.ask.id) : paths.sent(t.ask.id)} title={words} aria-label={words} data-ask={t.ask.id}>
              <Icon name={t.icon} />
              {side === "yours" ? "Asks" : "Asked"}
            </Link>
          );
        if (t.soon)
          return (
            <span key={t.kind} className="pp-chip soon" title={words} role="img" aria-label={words}>
              <Icon name={t.icon} />
              Ends {shortDay(t.soon)}
              {pen}
            </span>
          );
        return (
          <span key={t.kind} className="pp-tile" title={words} role="img" aria-label={words}>
            <Icon name={t.icon} />
            {pen}
          </span>
        );
      })}
      {tiles.length > shown.length && (
        <span className="pp-tile more" aria-label={`and ${tiles.length - shown.length} more`}>
          +{tiles.length - shown.length}
        </span>
      )}
    </>
  );
}

interface Someone {
  id: string;
  name: string;
  handle: string;
  out?: PersonGroup;
  in?: PersonGroup;
  sees: Tile[];
  shares: Tile[];
  lastUsed: number;
}

/**
 * People beside a person (D186): on a wide screen the list and the chosen
 * person's page side by side, as on the Mac and iPad; narrower, one or the
 * other, the list at People and the person at their own address.
 */
export function PeopleSplit({ selected, children }: { selected?: string; children?: ReactNode }) {
  return (
    <div className={"pp-split" + (selected ? " has-person" : "")}>
      <div className="pp-col">
        <PeoplePage selected={selected} />
      </div>
      <div className="pp-pane">
        {children ?? (
          <Empty title="Choose someone" icon="users">
            Their page shows what they see of yours, what they share with you and what waits.
          </Empty>
        )}
      </div>
    </div>
  );
}

/** The search, kept while you move between the list and a person beside it. */
let lastSearch = "";

export function PeoplePage({ selected }: { selected?: string } = {}) {
  const { me, setup } = useReady();
  const guest = useGuest();
  const outData = useQueryLoad(directionLoad("out"));
  const inData = useQueryLoad(directionLoad("in"));
  const [side, setSide] = useSearchParam("side", "");
  const [sort, setSort] = useSearchParam("sort", "name");
  const [account, setAccount] = useSearchParam("account", "");
  const [q, setQ] = useState(lastSearch);
  useEffect(() => {
    lastSearch = q;
  }, [q]);
  const needle = useDebounced(q.trim().toLowerCase());
  const listed = useShown(STEP);
  const out = outData.data;
  const inn = guest ? { people: [] as PersonGroup[], complete: true } : inData.data;
  // A connector's Who sees it opens the people who see that account.
  const shownSide: Side | "" = account ? "yours" : side === "yours" || side === "theirs" ? side : "";

  const everyone = useMemo(() => {
    if (!out || !inn) return null;
    const all = new Map<string, Someone>();
    const add = (g: PersonGroup, dir: "out" | "in") => {
      // Your own agents asking for your own data are not someone else.
      if (g.person.id === me.id) return;
      const s = all.get(g.person.id) ?? { id: g.person.id, name: g.name, handle: g.person.handle, sees: [], shares: [], lastUsed: 0 };
      s[dir] = g;
      s.lastUsed = Math.max(s.lastUsed, g.lastUsed);
      all.set(g.person.id, s);
    };
    for (const g of out.people) add(g, "out");
    for (const g of inn.people) add(g, "in");
    for (const s of all.values()) {
      s.sees = tilesOf(s.out, setup, account);
      s.shares = tilesOf(s.in, setup);
    }
    return [...all.values()];
  }, [out, inn, me.id, setup, account]);

  const [showGone, setShowGone] = useState(false);
  const { list, gone, counts, twins } = useMemo(() => {
    const people = everyone ?? [];
    const onSide = (s: Someone) => (shownSide === "yours" ? (account ? !!s.out?.live.some((p) => covers(p, account)) : !!s.out) : shownSide === "theirs" ? !!s.in : true);
    const kinds = (s: Someone) => [...(shownSide !== "theirs" ? s.sees : []), ...(shownSide !== "yours" ? s.shares : [])].map((t) => t.kind);
    const found = people.filter((s) => onSide(s) && matchesAny(needle, s.name, s.handle, ...kinds(s)));
    const byName = (a: Someone, b: Someone) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    const within = sort === "recent" ? (a: Someone, b: Someone) => b.lastUsed - a.lastUsed || byName(a, b) : byName;
    found.sort(within);
    // Two people with one name are told apart by their usernames.
    const names = new Map<string, number>();
    for (const s of people) names.set(s.name.toLowerCase(), (names.get(s.name.toLowerCase()) ?? 0) + 1);
    // Someone with nothing live or asked for on the shown side waits behind one row.
    const current = (s: Someone) => shownLines(s, shownSide) > 0;
    return {
      list: found.filter(current),
      gone: found.filter((s) => !current(s)),
      counts: { yours: people.filter((s) => s.out?.live.length).length, theirs: people.filter((s) => s.in?.live.length).length },
      twins: (s: Someone) => (names.get(s.name.toLowerCase()) ?? 0) > 1,
    };
  }, [everyone, shownSide, account, needle, sort]);

  const error = outData.error || (!guest && inData.error);
  const accountLabel = account && out?.connections.find((c) => c.id === account)?.external_account_label;
  return (
    <div className="narrow wide people">
      <PageTitle kind="people" title="People">
        {everyone && (
          <p className="lede-line">
            {counts.yours || counts.theirs
              ? [counts.yours && `${plural(counts.yours, "person sees", "people see")} your data`, counts.theirs && `${plural(counts.theirs, "person shares", "people share")} with you`].filter(Boolean).join(" · ") + "."
              : "Nobody sees your data, and nobody shares with you yet."}
          </p>
        )}
      </PageTitle>
      {accountLabel && (
        <p className="sfilter">
          Who sees {accountLabel} ·{" "}
          <button type="button" className="lnk" onClick={() => setAccount("")}>
            Show everyone
          </button>
        </p>
      )}
      {!everyone ? (
        error ? <Notice tone="error">{error}</Notice> : <Loading />
      ) : (
        <>
          {(!out?.complete || !inn?.complete) && <Notice>Showing the first 2,000 permissions.</Notice>}
          <div className="pp-tools">
            {!guest && !account && (
              <div className="seg view-seg" role="group" aria-label="Which way">
                <button type="button" aria-pressed={!shownSide} onClick={() => setSide("")}>
                  Everyone
                </button>
                <button type="button" aria-pressed={shownSide === "yours"} onClick={() => setSide("yours")}>
                  You share
                </button>
                <button type="button" aria-pressed={shownSide === "theirs"} onClick={() => setSide("theirs")}>
                  They share
                </button>
              </div>
            )}
            {everyone.length > 0 && <ListFilter label="Find a person or data" value={q} onChange={setQ} />}
            <label className="pp-sort">
              <span>Sort</span>
              <select value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="name">Name</option>
                <option value="recent">Recently used</option>
              </select>
            </label>
          </div>
          {list.length > 0 || gone.length > 0 ? (
            <>
              {list.length > 0 && (
                <div className="slist hcard pp-list">
                  {list.slice(0, listed.shown).map((s) => (
                    <PersonRow key={s.id} s={s} side={shownSide} twin={twins(s)} on={s.id === selected} />
                  ))}
                  <ShowMore total={list.length} shown={listed.shown} first={STEP} onMore={listed.more} onFewer={listed.fewer} />
                </div>
              )}
              {gone.length > 0 && (
                <div className="slist hcard pp-list pp-gone">
                  <button type="button" className="hrow pp-gone-btn" aria-expanded={showGone} onClick={() => setShowGone(!showGone)} data-gone={gone.length}>
                    <span className="t1">{plural(gone.length, "person you no longer share with", "people you no longer share with")}</span>
                    <Icon name="chevron" className={"pp-chev" + (showGone ? " open" : "")} />
                  </button>
                  {showGone && gone.map((s) => <PersonRow key={s.id} s={s} side={shownSide} twin={twins(s)} on={s.id === selected} />)}
                </div>
              )}
            </>
          ) : needle ? (
            <Empty title="No one matches">Try another name or kind of data, or clear the search.</Empty>
          ) : (
            <Empty title="Nobody yet" icon="users">
              When someone’s agent asks for your data and you approve it, or someone shares theirs with you, they appear here.
            </Empty>
          )}
        </>
      )}
    </div>
  );
}

/** How many of a person's lines show on a side of the switch: a line has tiles. */
export function shownLines(s: Pick<Someone, "sees" | "shares">, side: Side | ""): number {
  return (side !== "theirs" && s.sees.length ? 1 : 0) + (side !== "yours" && s.shares.length ? 1 : 0);
}

/** A side's line: its words, then its tiles. */
function Line({ side, tiles }: { side: Side; tiles: Tile[] }) {
  return (
    <span className="pp-line" data-side={side}>
      <span className="pp-w">{side === "yours" ? "You share" : "They share"}</span>
      <Tiles tiles={tiles} side={side} />
    </span>
  );
}

function PersonRow({ s, side, twin, on }: { s: Someone; side: Side | ""; twin: boolean; on: boolean }) {
  const sees = side !== "theirs" && s.sees.length > 0;
  const shares = side !== "yours" && s.shares.length > 0;
  // Their page in the direction the row is about; both directions are on it.
  const to = paths.person(side === "theirs" || !s.out ? "in" : "out", s.id);
  return (
    <div className={"hrow pp-row" + (on ? " on" : "")} data-person={s.id}>
      <span className="face">
        <Avatar id={s.id} name={s.name} />
      </span>
      <span className="t">
        <Link className="t1 pp-name" to={to} aria-current={on ? "page" : undefined}>
          <b>{s.name}</b>
          {twin && <span className="pp-handle"> @{s.handle}</span>}
        </Link>
        {sees && <Line side="yours" tiles={s.sees} />}
        {shares && <Line side="theirs" tiles={s.shares} />}
        {!sees && !shares && <span className="t2">Nothing shared now</span>}
      </span>
      <Icon name="chevron" className="pp-chev" />
    </div>
  );
}

/**
 * What someone can do with your data, as the rest of their row's sentence:
 * "can see your calendar and email", "can read your documents", "can send
 * email for you". Calendars and locations are seen, email and documents read.
 */
export function canLine(perms: Perm[], setup: ReturnType<typeof useReady>["setup"]) {
  const reads = perms.filter((p) => !isAction(p.g.template, setup));
  const acts = perms.filter((p) => isAction(p.g.template, setup));
  const parts: string[] = [];
  if (reads.length) {
    const what = seesLine(reads.map((p) => ({ template: p.g.template, connector: p.g.connector })), "out", setup)
      .split(/, | and /)
      .map((w) => w.toLowerCase())
      // The calendar leads, as on the chips; "your" once before a run of plain nouns.
      .sort((a, b) => Number(!/^(calendar|when )/.test(a)) - Number(!/^(calendar|when )/.test(b)))
      .map((w, i, all) => (/^(when|where) /.test(w) || (i > 0 && !/^(when|where) /.test(all[i - 1]!)) ? w : "your " + w));
    const sees = reads.some((p) => ["Calendar", "Location"].includes(capability(p.g.connector)));
    parts.push(`${sees ? "see" : "read"} ${joinAnd(what)}`);
  }
  if (acts.length)
    parts.push(
      seesLine(acts.map((p) => ({ template: p.g.template, connector: p.g.connector })), "out", setup)
        .toLowerCase()
        .replace(/\b(\w+)s (for you)/g, "$1 $2")
        .replace(/^acts/, "act"),
    );
  return "can " + joinAnd(parts);
}

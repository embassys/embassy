// One person, the same page whichever side you came from (D186): their name
// and what is true between you, as chips; what you share with them, then what
// they share with you, each with what waits in its list; their recent
// uses; one way to end everything between you; then, quietly, blocking and
// what ended. Each permission opens its own page.
import { useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import { ago, capability, DAY, firstName, kindIcon, num, plural, possessive, when } from "../format";
import { askText, decideBy, isAction, longWeekday, plainName, reviewText } from "../plain";
import { Link, navigate, paths } from "../router";
import { useInbox } from "../App";
import { brand } from "../brand";
import { useGuest, useLoad, useReady, useSession } from "../session";
import { Avatar, Dialog, FormError, Loading, MoreMenu, Notice, useSubmit, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";
import { ShowMore, STEP, useShown } from "../ui/lists";
import { WeekBars } from "../ui/Bars";
import { BlockDialog, ReportDialog, type BlockTarget } from "./blocking";
import { NicknameDialog } from "./dialogs";
import { limitSummary } from "../ui/Scope";
import { isEmailSearch, SearchTitle } from "../ui/Search";
import { cachedDirection, endsWithin, stoppedOf, type Dir, type Perm } from "./model";
import { PermRow, scopeOf, useWeekOf } from "./rows";

export function Back({ dir }: { dir: Dir }) {
  return (
    <Link className="back-lnk" to={paths.list(dir)}>
      <Icon name="back" />
      People
    </Link>
  );
}

export function PersonPage({ dir, id }: { dir: Dir; id: string }) {
  const inbox = useInbox();
  const toast = useToast();
  const { changed, version } = useSession();
  // A guest only shares: no nicknames, and nobody shares with them.
  const guest = useGuest();
  const out = useLoad(() => cachedDirection("out", version), []);
  const incoming = useLoad(() => cachedDirection("in", version), []);
  const [showEnded, setShowEnded] = useState(false);
  const shownEnded = useShown(STEP);
  const [nickname, setNickname] = useState<null | { kind: "person"; id: string; current: string }>(null);
  const [ending, setEnding] = useState(false);
  const [blocking, setBlocking] = useState<BlockTarget | null>(null);
  const [reporting, setReporting] = useState<BlockTarget | null>(null);
  const withdraw = useSubmit();
  const outP = useMemo(() => out.data?.people.find((x) => x.person.id === id), [out.data, id]);
  const inP = useMemo(() => incoming.data?.people.find((x) => x.person.id === id), [incoming.data, id]);
  const ended = useMemo(
    () => [...(outP?.perms ?? []).map((x) => [x, "out"] as const), ...(inP?.perms ?? []).map((x) => [x, "in"] as const)].filter(([x]) => x.state === "ended"),
    [outP, inP],
  );

  if (!out.data || (!guest && !incoming.data)) {
    const error = out.error || incoming.error;
    return <div className="narrow wide">{error ? <Notice tone="error">{error}</Notice> : <Loading />}</div>;
  }
  const p = outP ?? inP;
  if (!p)
    return (
      <div className="narrow wide detail">
        <Back dir={dir} />
        <Notice>Nothing is shared between you and this person.</Notice>
      </div>
    );
  const first = firstName(p.person.display_name);
  const reviews = inbox.reviews.filter((r) => r.requester?.id === id && !r.yours);
  const seesLive = outP?.live ?? [];
  const sharesLive = inP?.live ?? [];
  const asks = outP?.waiting ?? [];
  const mine = inP?.waiting ?? [];
  const lastUse = Math.max(outP?.lastUse ?? 0, inP?.lastUse ?? 0);

  const withdrawRequest = (requestId: string) =>
    void withdraw.run(async () => {
      await api("/v1/requests/" + requestId + "/withdraw", "POST", {});
      toast("Request withdrawn.");
      changed();
    });

  return (
    <div className="narrow wide detail ps2 ps3" data-person-page={id}>
      <Back dir={dir} />
      <div className="pd person">
        <div className="pd-h ps-h">
          <Avatar id={p.person.id} name={p.name} size="xl" />
          <div className="t">
            <h1 className="nm">{p.name}</h1>
            <span className="sub">
              @{p.person.handle}
              {p.name !== p.person.display_name && ` · ${p.person.display_name}`}
            </span>
          </div>
          <MoreMenu
            label={"More for " + p.name}
            items={[
              // A guest only shares: no nicknames.
              ...(guest ? [] : [{ label: "Private nickname", onSelect: () => setNickname({ kind: "person", id, current: p.perms[0]?.g.nickname || "" }) }]),
              { label: "Report " + first, onSelect: () => setReporting({ name: p.name, handle: p.person.handle }) },
            ]}
          />
        </div>

        {/* This week between you, as Home's: theirs of yours, else yours of theirs; it opens your activity with them. */}
        <PersonWeek id={id} first={first} sees={seesLive} shares={sharesLive} lastUse={lastUse} />

        {(seesLive.length > 0 || asks.length > 0 || reviews.length > 0) && (
          <PermSection title="You share" count={seesLive.length} perms={seesLive} dir="out" data="sees">
            {asks.map((r) => (
              <PendingRow key={r.id} id={r.id} connector={r.connector_slug} title={`Asks to ${askText(r.template_ref, r.params, r.template_name, r.search)}`} sub={decideBy(r.expires_at)}>
                <Link className="b sm primary" to={paths.request(r.id)}>
                  Review
                </Link>
              </PendingRow>
            ))}
            {reviews.map((r) => (
              <PendingRow key={r.review_id} id={r.review_id} connector={r.connector_slug ?? ""} title={`${possessive(first)} agent ${reviewText(r.template, r.effect === "mutation")}`} sub={decideBy(r.expires_at)}>
                <Link className="b sm primary" to={paths.review(r.review_id)}>
                  Review
                </Link>
              </PendingRow>
            ))}
          </PermSection>
        )}
        {(sharesLive.length > 0 || mine.length > 0) && (
          <PermSection title="They share" count={sharesLive.length} perms={sharesLive} dir="in" data="shares">
            {mine.map((r) => (
              <PendingRow key={r.id} id={r.id} connector={r.connector_slug} title={plainName(r.template_ref, r.template_name, r.search)} sub={`Waiting for ${first}`}>
                <button type="button" className="b sm tint" onClick={() => withdrawRequest(r.id)} disabled={withdraw.busy}>
                  Withdraw
                </button>
              </PendingRow>
            ))}
          </PermSection>
        )}
        {!seesLive.length && !sharesLive.length && !asks.length && !mine.length && !reviews.length && <p className="none">Nothing shared now.</p>}
        <FormError error={withdraw.error} />

        {/* Ending everything is the page's one destructive action, at its foot. */}
        {(seesLive.length > 0 || sharesLive.length > 0) && (
          <div className="person-end">
            <button type="button" className="b danger" data-end-all onClick={() => setEnding(true)}>
              End everything with {first}
            </button>
          </div>
        )}
        <p className="ps-quiet">
          <button type="button" className="lnk" onClick={() => setBlocking({ name: p.name, handle: p.person.handle })}>
            Block {first}
          </button>
          {ended.length > 0 && (
            <>
              {" · "}
              <button type="button" className="lnk" aria-expanded={showEnded} onClick={() => setShowEnded(!showEnded)}>
                {showEnded ? "Hide" : "Show"} {num(ended.length)} ended
              </button>
            </>
          )}
        </p>
        {showEnded && ended.length > 0 && (
          <div className="slist ended-list">
            {ended.slice(0, shownEnded.shown).map(([x, d]) => (
              <PermRow key={x.g.grant_id} perm={x} dir={d} />
            ))}
            <ShowMore total={ended.length} shown={shownEnded.shown} first={STEP} onMore={shownEnded.more} onFewer={shownEnded.fewer} />
          </div>
        )}
      </div>
      <NicknameDialog target={nickname} onClose={() => setNickname(null)} />
      <BlockDialog target={blocking} onClose={() => setBlocking(null)} onBlocked={() => navigate(paths.list(dir))} />
      <ReportDialog target={reporting} onClose={() => setReporting(null)} onBlocked={() => navigate(paths.list(dir))} />
      {ending && <EndEverything first={first} name={p.name} sees={seesLive} shares={sharesLive} onClose={() => setEnding(false)} />}
    </div>
  );
}

/** What waits on one side: the kind's tile, what it is, when, and its one action. */
function PendingRow({ id, connector, title, sub, children }: { id: string; connector: string; title: string; sub: string; children: ReactNode }) {
  return (
    <div className="hrow ps-row ps-pending" data-waiting={id}>
      <span className="pp-tile" aria-hidden="true">
        <Icon name={kindIcon(connector)} />
      </span>
      <span className="t">
        <span className="t1">{title}</span>
        <span className="t2">{sub}</span>
      </span>
      {children}
    </div>
  );
}

/** The last seven days' days, oldest first, by their initials. */
const lastDays = () => Array.from({ length: 7 }, (_, i) => new Date(Date.now() - (6 - i) * DAY));

/**
 * This week between you, as Home's: how many times they used your data (or,
 * when they only share, you used theirs), when last, how many were stopped,
 * and a bar a day. It opens your activity with them.
 */
function PersonWeek({ id, first, sees, shares, lastUse }: { id: string; first: string; sees: Perm[]; shares: Perm[]; lastUse: number }) {
  const count = (perms: Perm[]) => perms.reduce((n, x) => n + (x.g.uses_7d ?? 0), 0);
  const side: Dir = count(sees) > 0 || !shares.length ? "out" : "in";
  const perms = side === "out" ? sees : shares;
  const week = useWeekOf(perms, side);
  const total = week ? week.reduce((n, v) => n + v, 0) : count(perms);
  const stopped = sees.reduce((n, x) => n + stoppedOf(x), 0);
  const days = lastDays();
  const what = side === "out" ? (total === 1 ? `time ${first} used your data` : `times ${first} used your data`) : total === 1 ? `time you used ${possessive(first)} data` : `times you used ${possessive(first)} data`;
  return (
    <Link className={"home-hero ps-hero" + (total ? "" : " zero")} to={paths.activity() + "?view=every&person=" + id + (side === "out" ? "" : "&role=requester")} aria-labelledby="h-person-week" data-week>
      <span className="hero-t">
        <h2 id="h-person-week">This week</h2>
        <span className="hn">
          {num(total)}
          <small>{what}</small>
        </span>
        <span className="hu">
          {lastUse ? "Last used " + ago(lastUse) : total ? "" : "Not used yet"}
          {stopped > 0 && (
            <>
              {(lastUse || !total) && " · "}
              <em className="amb-t" data-stopped>
                {num(stopped)} stopped
              </em>
            </>
          )}
        </span>
      </span>
      {week && <WeekBars values={week} days={days.map((d) => longWeekday(d).slice(0, 1))} label={"Uses per day this week: " + days.map((d, i) => `${longWeekday(d)} ${num(week[i] ?? 0)}`).join(", ")} />}
    </Link>
  );
}

/** One confirmation for both sides: what they lose of yours, and what you stop using of theirs. */
function EndEverything({ first, name, sees, shares, onClose }: { first: string; name: string; sees: Perm[]; shares: Perm[]; onClose: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  return (
    <Dialog title={`End everything with ${first}?`} open onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit.run(async () => {
            for (const x of [...sees, ...shares]) await api("/v1/grants/" + x.g.grant_id + "/revoke", "POST", { reason: `Ended from the ${brand().name} app` });
            toast(`Everything with ${first} ended.`);
            onClose();
            changed();
          });
        }}
      >
        <ul className="end-list">
          {sees.length > 0 && (
            <li>
              {name} loses {plural(sees.length, "permission")} to your data
            </li>
          )}
          {shares.length > 0 && (
            <li>
              You stop using {plural(shares.length, "permission")} {first} gave you
            </li>
          )}
        </ul>
        <p>This happens straight away. Either of you can ask again later.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Keep it
          </button>
          <button type="submit" className="b sm danger" disabled={submit.busy}>
            End everything
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Rows a section shows before See all. */
const FIRST = 5;

/** What one side holds, with its count: a row per permission, each opening its own page, then what waits, dashed. */
function PermSection({ title, count, perms, dir, data, children }: { title: string; count: number; perms: Perm[]; dir: Dir; data: string; children?: ReactNode }) {
  const { shown, more, fewer } = useShown(FIRST);
  // What ends soonest first; no end last.
  const sorted = useMemo(() => [...perms].sort((a, b) => (a.ends?.getTime() ?? Infinity) - (b.ends?.getTime() ?? Infinity)), [perms]);
  return (
    <section {...{ ["data-" + data]: "" }}>
      <div className="hsh">
        <h2>
          {title}
          {count > 0 && <span className="ps-n">{num(count)}</span>}
        </h2>
      </div>
      <div className="slist hcard">
        {sorted.slice(0, shown).map((x) => (
          <SeeRow key={x.g.grant_id} perm={x} dir={dir} />
        ))}
        {children}
        <ShowMore total={sorted.length} shown={shown} first={FIRST} onMore={more} onFewer={fewer} />
      </div>
    </section>
  );
}

/**
 * One permission, to scan at a glance: its kind's tile (with a pen when it
 * acts), what it is in a few words, and its end at the right, amber within
 * two days. What limits it is on its own page.
 */
function SeeRow({ perm, dir }: { perm: Perm; dir: Dir }) {
  const { setup } = useReady();
  const search = isEmailSearch(perm.g.template) && perm.g.search?.rows?.length ? perm.g.search : null;
  const kind = perm.g.template.startsWith("notes.") ? "Documents" : capability(perm.g.connector);
  const limit = search ? "" : (limitSummary(scopeOf(perm.g, dir), setup).split(" · ")[0] ?? "");
  const soon = endsWithin(perm, 2 * DAY);
  const end = perm.paused ? "Paused" : perm.g.once ? "One use" : perm.ends ? "Ends " + when(perm.ends) : "No end";
  return (
    <Link className="hrow ps-row" to={paths.permission(dir, perm.g.grant_id)} data-grant={perm.g.grant_id}>
      <span className={"pp-tile " + dir} aria-hidden="true">
        <Icon name={kindIcon(perm.g.connector)} />
        {isAction(perm.g.template, setup) && (
          <span className="pen">
            <Icon name="pen" />
          </span>
        )}
      </span>
      <span className="t">
        <span className="t1">
          {search ? (
            <SearchTitle search={search} />
          ) : (
            <>
              <b>{kind}</b>
              {limit && <span className="ps-lim"> · {limit.replace(/^./, (c) => c.toLowerCase())}</span>}
            </>
          )}
        </span>
      </span>
      <span className={"ps-end" + (soon ? " soon" : perm.paused ? " amb" : "")} data-ends>
        {end}
      </span>
      <Icon name="chevron" className="hchev" />
    </Link>
  );
}

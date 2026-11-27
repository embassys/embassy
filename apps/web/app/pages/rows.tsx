// Slim rows for people and permissions: a name, one plain line of what they
// see, and one status on the right. The exact limits and parts of each
// permission are on its own page.
//
// Every list row has the same parts, so long names behave the same way
// everywhere: the name stays on one line and ends in an ellipsis, a username
// after it gives way first, the description may take two lines, and the
// status never squeezes the name. In a narrow list (a container query on the
// list) the status moves under the description in every row of that list.
// A row's button sits at its bottom right, never inside its text.
import type { ReactNode } from "react";
import { capability, capital, DAY, day, firstName, kindIcon, num, plural, possessive, reviewConnector, templateSlug, when } from "../format";
import { askText, isAction, lastUsed, plainName, reviewText, seesLine } from "../plain";
import { Link, paths } from "../router";
import { useLoad, useReady, useSession } from "../session";
import type { AccessGrant, PermissionRequest, ReviewItem } from "../types";
import { Avatar, Badge } from "../ui/bits";
import { AccountsLine, AccountTile, AddressGlyph, MiniWeek, SharedThumb, type AccountRef } from "../ui/entities";
import { Icon } from "../ui/icons";
import { limitLine, restLimits, rowTitle, sharedShape, type ScopeOf } from "../ui/Scope";
import { endedText, endingInUse, endsWithin, loadDays, stoppedOf, type Dir, type Perm, type PersonGroup } from "./model";

/** A permission's limits and shared parts, with who checks it when someone does. */
export function scopeOf(g: AccessGrant, dir: Dir): ScopeOf {
  const checks = g.review_requirements || {};
  const owner = firstName(g.owner.display_name);
  const check = checks.before_release
    ? dir === "out" ? "You check first" : `${owner} checks first`
    : checks.before_mutation
      ? dir === "out" ? "You confirm each time" : `${owner} confirms each time`
      : undefined;
  return {
    connector: g.connector,
    template: g.template_name,
    ref: g.template,
    params: g.params,
    fields: g.returned_fields,
    window: g.data_window,
    check,
    scope: g.scope,
    search: g.search,
  };
}

/** End date: quiet, and red only when it is in use and ends within two days. */
export function UntilBadge({ ends, urgent = false }: { ends: Date | number; urgent?: boolean }) {
  const t = typeof ends === "number" ? ends : ends.getTime();
  if (!isFinite(t)) return null;
  return (
    <Badge tone={urgent ? "red" : "q"} icon="clock">
      {"Ends " + when(new Date(t))}
    </Badge>
  );
}

/**
 * A row's first line: the name on one line, ending in an ellipsis when it is
 * too long, and an optional "· @username" that gives way before the name does.
 */
export function NameLine({ name, handle }: { name: ReactNode; handle?: string | null }) {
  return (
    <span className="nm">
      <b>{name}</b>
      {handle && <span className="h">· @{handle}</span>}
    </span>
  );
}

export type Tone = "" | "red" | "red pill" | "amb pill" | "amb";

/** One status at the right of a row; red and amber only where they mean something. */
export function Status({ tone = "", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={"st" + (tone ? " " + tone : "")}>{children}</span>;
}

const stopped = (n: number) => `${num(n)} stopped`;

/**
 * What a person's row says on the right, by priority: waiting for you, in use
 * and ending within two days, stopped this week, then the last use. A paused
 * account is never a person's status; see PausedNote.
 */
export function personStatus(p: PersonGroup, dir: Dir, reviews = 0): { tone: Tone; text: string } {
  if (dir === "out" && (p.waiting.length || reviews)) return { tone: "red pill", text: "Waiting for you" };
  if (dir === "in" && p.waiting.length && !p.live.length) return { tone: "", text: "Waiting for them" };
  if (!p.live.length) return { tone: "", text: "Ended" };
  const ending = p.live.filter(endingInUse).sort((a, b) => a.ends!.getTime() - b.ends!.getTime())[0];
  if (ending) return { tone: "red", text: "Ends " + when(ending.ends!) };
  if (p.refused7) return { tone: "amb pill", text: stopped(p.refused7) };
  if (dir === "in") return { tone: "", text: p.uses7 ? plural(p.uses7, "use") + " this week" : "Not used this week" };
  return { tone: "", text: p.lastUse ? lastUsed(p.lastUse) : "Not used yet" };
}

type Seen = { template: string; connector: string };

/** The icon for one permission: its kind of data, or what an action does. */
function seenIcon(p: Seen, setup: ReturnType<typeof useReady>["setup"]) {
  const slug = templateSlug(p.template);
  if (isAction(p.template, setup)) return slug.startsWith("calendar") ? "created" : slug.startsWith("docs.") ? "notes" : "send";
  return slug === "notes.search" ? "file" : kindIcon(p.connector);
}

/**
 * What someone sees, drawn: one small icon per kind of data (email, calendar,
 * documents), then any action, in a stable order. The words ("Email and
 * calendar") are its tooltip and what a screen reader hears.
 */
export function KindIcons({ perms, dir }: { perms: Seen[]; dir: Dir }) {
  const { setup } = useReady();
  if (!perms.length) return null;
  const words = seesLine(perms, dir, setup);
  const order: Record<string, number> = { mail: 0, calendar: 1, file: 2 };
  const rank = (p: Seen) => (isAction(p.template, setup) ? 10 : 0) + (order[seenIcon(p, setup)] ?? 3);
  const icons = [...new Set([...perms].sort((a, b) => rank(a) - rank(b)).map((p) => seenIcon(p, setup)))];
  return (
    <span className="kinds" title={words}>
      {icons.map((i) => (
        <Icon key={i} name={i} />
      ))}
      <span className="sr-only">{words}</span>
    </span>
  );
}

export function PersonRow({
  p,
  dir,
  showHandle = false,
  to,
  line,
  status,
  marker,
}: {
  p: PersonGroup;
  dir: Dir;
  showHandle?: boolean;
  to?: string;
  line?: string;
  status?: { tone: Tone; text: string };
  /** A quiet second line on the right, such as "ChatGPT blocked". */
  marker?: ReactNode;
}) {
  const s = status ?? personStatus(p, dir);
  const seen = (p.live.length ? p.live : p.perms).map((x) => ({ template: x.g.template, connector: x.g.connector }));
  // Ended access says until when; a waiting person's line says what they ask.
  const last = p.live.length ? 0 : Math.max(0, ...p.perms.map((x) => x.ends?.getTime() ?? 0));
  const after = line ?? (last ? "until " + day(new Date(last)) : "");
  return (
    <Link className="srow prow" to={to ?? paths.person(dir, p.person.id)} data-person={p.person.id}>
      <Avatar id={p.person.id} name={p.name} />
      <span className="t">
        <NameLine name={p.name} handle={showHandle ? p.person.handle : null} />{" "}
        <span className="d kline">
          <KindIcons perms={seen} dir={dir} />
          {after && <span className="kt">{after}</span>}
        </span>
      </span>
      <span className="r">
        <Status tone={s.tone}>
          {/^Ends /.test(s.text) && <Icon name="calendar" />}
          {s.text}
        </Status>
        {marker}
      </span>
      <span className="go" aria-hidden="true" />
    </Link>
  );
}

/** A deadline in a few words: "Today 15:26", "Tomorrow 15:26", "Tue", "12 Oct". */

/**
 * Someone waiting on you, in You share's Needs you: their island with what is
 * waiting on it (Home's badge: a tick for results to check, a paper plane for
 * an action to confirm, none for a request), what they ask in a few words with
 * its kind icon (and the account, when you have several of that kind), and the
 * deadline, muted: Home carries the urgency. Until 2026-10-10 the row said
 * "Asking to …" and "Waiting for you" in red.
 */
export function NeedsRow({
  p,
  showHandle,
  to,
  request,
  review,
  account,
}: {
  p: PersonGroup;
  showHandle: boolean;
  to: string;
  request?: PermissionRequest;
  review?: ReviewItem;
  account?: AccountRef | null;
}) {
  const mutation = review?.effect === "mutation";
  const what = request ? "asks to " + askText(request.template_ref, request.params, request.template_name, request.search) : reviewText(review!.template, mutation);
  const line = request
    ? capital(askText(request.template_ref, request.params, request.template_name, request.search))
    : plainName(review!.template, "") || capital(what.replace(/^has /, ""));
  const due = new Date(request?.expires_at ?? review!.expires_at);
  return (
    <Link className="srow prow needrow" to={to} data-person={p.person.id} aria-label={`${possessive(p.name)} agent ${what}, decide by ${when(due)}`}>
      <span className="face">
        <Avatar id={p.person.id} name={p.name} />
        {review && (
          <span className={"face-b" + (mutation ? " act" : "")} aria-hidden="true">
            <Icon name={mutation ? "send" : "status"} />
          </span>
        )}
      </span>
      <span className="t" aria-hidden="true">
        <NameLine name={p.name} handle={showHandle ? p.person.handle : null} />{" "}
        <span className="d kline">
          <span className="kinds">
            <Icon name={kindIcon(request?.connector_slug ?? (review ? reviewConnector(review) : account?.slug ?? ""))} />
          </span>
          <span className="kt">{line}</span>
          {account && <AccountTile slug={account.slug} name={account.name} />}
        </span>
      </span>
      <span className="r" aria-hidden="true">
        <span className="pdate due-quiet" title="Decide by">
          <Icon name="calendar" />
          {capital(when(due))}
        </span>
      </span>
      <span className="go" aria-hidden="true" />
    </Link>
  );
}

/** The accounts a permission reads, as the account visual wants them (owner view only). */
export function accountRefs(perm: Perm): AccountRef[] {
  return perm.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    slug: a.connection?.connector_slug ?? perm.g.connector,
    name: a.connection?.connector_display_name ?? capability(perm.g.connector),
    warn: !!a.connection && a.connection.status === "needs_reauth",
  }));
}

const weeks = new Map<string, Promise<number[] | null>>();
const emptyWeek = () => Array<number>(7).fill(0);

/** One permission's last seven days of allowed uses, oldest first, asked once per session version. */
function weekOf(perm: Perm, dir: Dir, version: number): Promise<number[] | null> {
  if (!((perm.g.uses_7d ?? 0) > 0 && perm.state !== "ended")) return Promise.resolve(emptyWeek());
  const key = `${dir}:${perm.g.grant_id}:${version}`;
  let hit = weeks.get(key);
  if (!hit) {
    hit = loadDays(dir === "out" ? "owner" : "requester", 7, perm.g.grant_id).then((r) => (r ? r.days.map((d) => d.ok) : null));
    weeks.set(key, hit);
    hit.catch(() => weeks.delete(key));
  }
  return hit;
}

/**
 * The last seven days of allowed uses of one or more permissions, summed,
 * from the server's daily counts. Asked only for permissions used this week:
 * an unused one is seven empty days without a request. Null when the server
 * has no daily counts, so the row shows its count alone.
 */
export function useWeekOf(perms: Perm[], dir: Dir): number[] | null {
  const { version } = useSession();
  const used = perms.some((p) => (p.g.uses_7d ?? 0) > 0 && p.state !== "ended");
  const key = perms.map((p) => p.g.grant_id).join(",");
  const loaded = useLoad(async () => {
    const all = await Promise.all(perms.map((p) => weekOf(p, dir, version)));
    if (all.some((w) => !w)) return null;
    return emptyWeek().map((_, i) => all.reduce((n, w) => n + (w![i] ?? 0), 0));
  }, [key, dir]);
  return loaded.data ?? (used ? null : emptyWeek());
}

/** "Sent after your approval": only for a permission whose results or actions wait for a check. */
export function approvalText(g: AccessGrant, dir: Dir) {
  const checks = g.review_requirements || {};
  const owner = firstName(g.owner.display_name);
  if (checks.before_release) return dir === "out" ? "Sent after your approval" : `Sent after ${possessive(owner)} approval`;
  if (checks.before_mutation) return dir === "out" ? "Runs after you confirm" : `Runs after ${owner} confirms`;
  return "";
}

/** The end of a permission at the right of its row: muted, red only when it ends within two days. */
export function EndDate({ perm, group }: { perm: Perm; group?: Perm[] }) {
  // A row over several permissions shows the one that ends first.
  if (group && group.length > 1) {
    const live = group.filter((x) => x.state !== "ended" && x.ends).sort((x, y) => x.ends!.getTime() - y.ends!.getTime());
    perm = live[0] ?? perm;
  }
  if (perm.state === "ended") return <span className="pdate">{endedText(perm.g)}</span>;
  // Approved for one use: it ends when used, or after its week.
  if (perm.g.once) return <span className="pdate" title={perm.ends ? "One use, until " + day(perm.ends) : "One use"} data-once>One use</span>;
  if (!perm.ends) return <span className="pdate">No end date</span>;
  const soon = endsWithin(perm, 2 * DAY);
  const ends = perm.ends;
  return (
    <span className={"pdate" + (soon ? " soon" : "")} title="Access ends">
      <Icon name="calendar" />
      {capital(when(ends))}
    </span>
  );
}

/**
 * A week of use: seven small bars and the count, stopped uses after it. The
 * bars only when there were uses, and only in a wide list; nothing at all
 * when unused. Until 2026-10-10 an unused row said "No uses" by empty bars.
 */
export function WeekUse({ perm, dir, group }: { perm: Perm; dir: Dir; group?: Perm[] }) {
  const all = group && group.length > 1 ? group : [perm];
  const days = useWeekOf(all, dir);
  const uses = all.reduce((n, x) => n + (x.g.uses_7d ?? 0), 0);
  const refused = all.reduce((n, x) => n + stoppedOf(x), 0);
  if (all.every((x) => x.state === "ended")) return null;
  // Unused shows nothing; screen readers still hear it (owner, 2026-10-10).
  if (!uses && !refused) return <span className="sr-only">Not used this week</span>;
  return (
    <span className="st puse" title={plural(uses, "use") + " this week"}>
      {days && uses > 0 && <MiniWeek days={days} today={6} />}
      {uses ? plural(uses, "use") : ""}
      {refused > 0 && (
        <em className="amb-t">
          {uses ? " · " : ""}
          {num(refused)} stopped
        </em>
      )}
    </span>
  );
}

/** That results or actions wait for an approval, as a tick whose words are its label; nothing when they go straight through. */
export function Approval({ g, dir }: { g: AccessGrant; dir: Dir }) {
  const text = approvalText(g, dir);
  if (!text) return null;
  return <ApprovalTick text={text} />;
}

export function ApprovalTick({ text }: { text: string }) {
  return (
    <span className="appr" title={text}>
      <Icon name="status" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/**
 * The accounts a row reads, as their tile and address; an account that needs
 * signing in again says so in amber instead of its address.
 */
export function RowAccounts({ accounts }: { accounts: AccountRef[] }) {
  if (!accounts.length) return null;
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only?.warn)
    return (
      <span className="atok warnt" data-accounts title={only.label}>
        <AccountTile slug={only.slug} name={only.name} warn />
        <span className="aname">Sign in again</span>
        <span className="sr-only">: {only.label}</span>
      </span>
    );
  return <AccountsLine accounts={accounts} />;
}

/**
 * A permission row in two lines (approved 2026-10-10): the one bold name with
 * its short limit after it and the end date on the right; then the drawing of
 * what crosses and the account it reads. Wide, the address follows the tile
 * and the approval tick, the week and the uses sit on the right; in a narrow
 * list (the rows container under 520px) the week, uses and tick follow the
 * tile inline, without the address, and only the date stays on the right.
 */
export function RowBody({ name, date, thumb, accounts, use, approval }: { name: ReactNode; date: ReactNode; thumb: ReactNode; accounts: ReactNode; use: ReactNode; approval: ReactNode }) {
  return (
    <span className="pbody pb2">
      <span className="l1">
        <span className="c-nm">{name}</span>
        <span className="c-date">{date}</span>
      </span>
      <span className="l2">
        <span className="c-thumb">{thumb}</span>
        {accounts && <span className="c-acct">{accounts}</span>}
        <span className="c-sp" aria-hidden="true" />
        {approval && <span className="c-appr">{approval}</span>}
        <span className="c-use">{use}</span>
      </span>
    </span>
  );
}

/**
 * A permission in three lines, built for scanning: one bold line that
 * identifies it (the address, the limit or its plain name), a drawing of what
 * crosses with any other limit, then the accounts it reads. On the right, line
 * by line, its end date, its week of use and, only when it applies, that
 * results wait for an approval. Exact parts and limits are on the
 * permission's own page. `group` (several permissions in one row, drawn as a
 * stack) is not used by any list today: every row is one permission.
 */
export function PermRow({
  perm,
  dir,
  showPerson = false,
  group,
  marker,
  hideAccounts = false,
}: {
  perm: Perm;
  dir: Dir;
  showPerson?: boolean;
  group?: Perm[];
  /** A quiet note on the right of the last line, such as "ChatGPT asks you first". */
  marker?: ReactNode;
  /** On an account's own page, the account goes without saying. */
  hideAccounts?: boolean;
}) {
  const { setup } = useReady();
  const all = group && group.length > 1 ? group : [perm];
  const g = perm.g;
  const scope = scopeOf(g, dir);
  const title = rowTitle(scope, setup, plainName(g.template, g.template_name, g.search));
  const shapes = all.map((x) => sharedShape(scopeOf(x.g, dir), setup));
  const on = [...new Set(shapes.flatMap((x) => x.on))];
  const label = [...new Set(shapes.map((x) => x.words))].join(" / ");
  const rest = restLimits(scope, setup);
  const seen = new Set<string>();
  const accounts = dir === "out" && !hideAccounts ? all.flatMap(accountRefs).filter((a) => !seen.has(a.id) && !!seen.add(a.id)) : [];
  const approval = all.map((x) => approvalText(x.g, dir)).find(Boolean) ?? "";
  return (
    <>
      <Link className={"srow prow permrow prow3" + (all.every((x) => x.state === "ended") ? " over" : "")} to={paths.permission(dir, g.grant_id)} data-grant={g.grant_id}>
        {showPerson && <Avatar id={perm.person.id} name={perm.person.display_name} />}
        <RowBody
          name={
            <span className="nm psend">
              {!showPerson && (title.address ? <AddressGlyph value={title.address} /> : title.icon ? <Icon name={title.icon} className="glyph" /> : null)}
              {!showPerson && title.word && <span className="pre">{title.word}</span>}
              <b>{showPerson ? perm.person.display_name : title.text}</b>
              {(showPerson || rest || all.length > 1) && (
                <span className="lim lim-line">
                  {[showPerson ? limitLine(scope, setup) : rest, all.length > 1 ? plural(all.length, "permission") : ""].filter(Boolean).join(" · ")}
                </span>
              )}
            </span>
          }
          date={<EndDate perm={perm} group={all} />}
          thumb={<SharedThumb kind={shapes[0]!.kind} on={on} label={label} stack={all.length} />}
          use={<WeekUse perm={perm} dir={dir} group={all} />}
          accounts={accounts.length > 0 ? <RowAccounts accounts={accounts} /> : null}
          approval={
            approval || marker ? (
              <>
                {approval && <ApprovalTick text={approval} />}
                {marker}
              </>
            ) : null
          }
        />
        <span className="go" aria-hidden="true" />
      </Link>
      {all.map((x) => (
        <PausedNote key={x.g.grant_id} perm={x} dir={dir} />
      ))}
    </>
  );
}

/**
 * Why a permission can't be answered right now, in a quiet line rather than
 * amber: the owner's account needs signing in again, was disconnected or its
 * access period ended (`expired`; the end date itself is not shown).
 */
export function PausedNote({ perm, dir }: { perm: Perm; dir: Dir }) {
  if (!perm.paused) return null;
  if (dir === "in")
    return (
      <p className="pnote" data-paused={perm.g.grant_id}>
        Not available right now:{" "}
        {perm.paused === "expired"
          ? `access to ${possessive(firstName(perm.person.display_name))} account has ended`
          : `${firstName(perm.person.display_name)} needs to reconnect their account`}
      </p>
    );
  // Named only when the permission reads from one account; otherwise "your account".
  const name = perm.account?.connector_display_name;
  const fix =
    perm.paused === "disconnected"
      ? `reconnect ${name ?? "your account"}`
      : perm.paused === "expired"
        ? name
          ? `your access to ${name} has ended`
          : "access to your account has ended"
        : `sign in to ${name ?? "your account"} again`;
  return (
    <p className="pnote" data-paused={perm.g.grant_id}>
      Can’t be answered right now — <Link to={paths.connections()}>{fix}</Link>
    </p>
  );
}

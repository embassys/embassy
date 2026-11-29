// Home: this week's use of your data, accounts to sign in to again, what
// needs you, then your connectors and agents side by side. Each section shows
// grey rows until its own data arrives, so Needs you never waits for the rest.
// It replaces the header inbox and the Waiting tab.
import { AgentFace, brandOfAgent, brandOfMaker } from "../ui/agentMark";
import type { AdminData } from "@embassys/contracts";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { needsReconnect, useInbox, waitingItems } from "../App";
import { ago, capital, DAY, num, plural, possessive, reviewConnector, when } from "../format";
import { assistantName, askText, decideBy, joinAnd, longWeekday, plainName, reviewText } from "../plain";
import { Link, navigate, paths, useSearchParam } from "../router";
import { credentialsLoad, useQueryLoad } from "../../start/queries";
import { useGuest, useLoad, useReady, useSession } from "../session";
import { api } from "../api";
import { hasAccountAccess, isBuiltIn, isLocationDevice, type Connection, type Credential, type ReviewItem } from "../types";
import { Avatar, colorFor, Empty, FormError, Notice, Tile, useSubmit } from "../ui/bits";
import { WeekBars } from "../ui/Bars";
import { Agent, Icon } from "../ui/icons";
import { AccountTile } from "../ui/entities";
import { SkRows, SkWeek } from "../ui/Skeleton";
import { PageTitle } from "../ui/title";
import { Split, useWide } from "../ui/split";
import { RequestPage } from "./Request";
import { QuestionsForAgents } from "./Question";
import { ReviewPage } from "./ResultCard";
import { liveAssistants, reviewAssistant, thingOf } from "./assistants";
import { directionLoad, manyAccountKinds, throughLinks, weekBars, weekLoad, weekTotals, type DirectionData, type Week } from "./model";
import { NameLine, Status } from "./rows";
import { bySignIn, firstOf, limitsLine, listedSignIns, providerName, providerLine } from "./signIns";
import { useAccounts } from "./YourAccounts";
import { askedHere, endJoin } from "../keys";
import { ApproveJoinDialog, useKeys } from "./secret-key";

export { liveAssistants };

/** Needs you shows this many decisions before "Show all N". */
const NEEDS_SHOWN = 10;

/**
 * What an admin still has to set up, until it is done: a service people
 * connect their accounts with, and email. Each line opens Server admin.
 */
function FinishSetup() {
  const { setup } = useReady();
  if (!setup.admin) return null;
  const services = setup.connectors.length === 0;
  const email = setup.email_set_up === false;
  if (!services && !email) return null;
  return (
    <section className="hsec" aria-labelledby="h-setup" data-finish-setup>
      <h2 id="h-setup">Finish setting up</h2>
      <div className="slist">
        {services && (
          <Link className="srow add-row" to="/app/admin/services" data-setup-left="services">
            <Tile icon="plug" className="av tile-av" />
            <span className="t">
              <NameLine name="Set up a service, such as Google" />{" "}
              <span className="d">Then people can connect their accounts and share from them.</span>
            </span>
            <span className="r" />
            <span className="go" aria-hidden="true" />
          </Link>
        )}
        {email && (
          <Link className="srow add-row" to="/app/admin/email" data-setup-left="email">
            <Tile icon="mail" className="av tile-av" />
            <span className="t">
              <NameLine name="Set up email" />{" "}
              <span className="d">Then invites and news of requests reach people by email.</span>
            </span>
            <span className="r" />
            <span className="go" aria-hidden="true" />
          </Link>
        )}
      </div>
    </section>
  );
}

/**
 * For admins: each change Embassys central made to the server's settings,
 * until an admin dismisses theirs (D149, D161). Their phones and email are
 * told too; this is for an admin with neither at hand.
 */
function SettingsNotices() {
  const { setup } = useReady();
  const { changed } = useSession();
  const dismiss = useSubmit();
  const notices = useLoad(
    async () => (setup.admin ? (await api<{ notices: { id: string; text: string; created_at: string }[] }>("/v1/admin/notices")).notices : []),
    [setup.admin],
  );
  if (!notices.data?.length) return null;
  return (
    <section className="hsec settings-notices" aria-label="Changes to this server" data-settings-notices>
      {notices.data.map((n) => (
        <Notice key={n.id}>
          <p>
            <b>{n.text}</b> <span className="note">{capital(ago(n.created_at))}.</span>
          </p>
          <div className="acts-row">
            <Link className="b sm" to="/app/admin/server">
              Server settings
            </Link>
            <button
              type="button"
              className="b sm quiet"
              disabled={dismiss.busy}
              onClick={() =>
                void dismiss.run(async () => {
                  await api(`/v1/admin/notices/${encodeURIComponent(n.id)}/dismiss`, "POST", {});
                  changed();
                })
              }
            >
              Dismiss
            </button>
          </div>
        </Notice>
      ))}
      <FormError error={dismiss.error} />
    </section>
  );
}

/**
 * For admins: other servers whose key is not the one first seen (D205).
 * Calls to and from one stop until an admin trusts its new key.
 */
function ServerKeyNotices() {
  const { setup } = useReady();
  const { changed } = useSession();
  const trust = useSubmit();
  const servers = useLoad(
    async () => (setup.admin ? (await api<{ changed: { server: string; seen_at: string }[] }>("/v1/admin/federation/keys")).changed : []),
    [setup.admin],
  );
  if (!servers.data?.length) return null;
  return (
    <section className="hsec settings-notices" aria-label="Other servers' keys" data-server-keys>
      {servers.data.map((s) => (
        <Notice key={s.server}>
          <p>
            <b>{s.server}’s key changed.</b> Calls to and from it stop until you trust its new key. Trust it only if {s.server}’s admin
            says they changed it. <span className="note">{capital(ago(s.seen_at))}.</span>
          </p>
          <div className="acts-row">
            <button
              type="button"
              className="b sm"
              disabled={trust.busy}
              onClick={() =>
                void trust.run(async () => {
                  await api(`/v1/admin/federation/keys/${encodeURIComponent(s.server)}/trust`, "POST", {});
                  servers.reload();
                  changed();
                })
              }
            >
              Trust new key
            </button>
          </div>
        </Notice>
      ))}
      <FormError error={trust.error} />
    </section>
  );
}

/**
 * A browser or phone asking to unlock the person's accounts (D206), on every
 * other device of theirs: approve it with the code it shows, or decline.
 */
function NewDeviceNotice() {
  const keys = useKeys();
  const decline = useSubmit();
  const [open, setOpen] = useState(false);
  const join = keys.data?.join;
  if (!join || askedHere(join)) return null;
  return (
    <section className="hsec settings-notices" aria-label="New device" data-device-join>
      <Notice>
        <p>
          <b>{join.name} wants to unlock your accounts.</b> Approve it only if it’s yours and you can see its code.
        </p>
        <div className="acts-row">
          <button type="button" className="b sm primary" onClick={() => setOpen(true)}>
            Approve
          </button>
          <button
            type="button"
            className="b sm quiet"
            disabled={decline.busy}
            onClick={() =>
              void decline.run(async () => {
                await endJoin();
                keys.reload();
              })
            }
          >
            Decline
          </button>
        </div>
      </Notice>
      <FormError error={decline.error} />
      <ApproveJoinDialog open={open} join={join} onClose={() => setOpen(false)} done={keys.reload} />
    </section>
  );
}

/**
 * Home beside what waits (D254): on a wide screen, Home and the request or
 * result you chose side by side, the soonest to expire until you choose, and
 * the next one once you decide. Narrower, or with nothing waiting, Home alone
 * and each item at its own address.
 */
export function HomeSplit({ selected, children }: { selected?: string; children?: ReactNode }) {
  const wide = useWide();
  const inbox = useInbox();
  const items = useMemo(() => waitingItems(inbox), [inbox.requests, inbox.reviews]); // eslint-disable-line react-hooks/exhaustive-deps
  const first = wide && !selected ? items[0] : undefined;
  const item = children ?? (first && (first.kind === "review" ? <ReviewPage id={first.id} /> : <RequestPage id={first.id} />));
  // A new item starts afresh, as on its own page.
  const shown = item ? <Fragment key={selected ?? first?.id}>{item}</Fragment> : undefined;
  return <Split className="home-split" chosen={!!selected} list={<HomePage chosen={selected ?? first?.id} />} item={shown} />;
}

export function HomePage({ chosen }: { chosen?: string } = {}) {
  const { me } = useReady();
  const guest = useGuest();
  const inbox = useInbox();
  // Embassy (D40): what the route loaded, from the query cache.
  const out = useQueryLoad(directionLoad("out"));
  const week = useQueryLoad(weekLoad("owner"));
  const credentials = useQueryLoad(credentialsLoad(guest));
  const [focus, setFocus] = useSearchParam("focus", "");
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  // The poll keeps these lists' identity while nothing changes, so this re-sorts only on news.
  const items = useMemo(() => waitingItems(inbox), [inbox.requests, inbox.reviews]); // eslint-disable-line react-hooks/exhaustive-deps
  const reconnects = inbox.connections.filter(needsReconnect);
  const joining = useJoining();
  const many = useMemo(() => manyAccountKinds(inbox.connections), [inbox.connections]);

  // Old links to a waiting card open that request or result, or stay here.
  useEffect(() => {
    if (!focus || !(inbox.loaded || inbox.failed)) return;
    const item = items.find((i) => i.id === focus);
    if (item) navigate(item.kind === "review" ? paths.review(item.id) : paths.request(item.id), { replace: true });
    else setFocus("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, inbox.loaded, inbox.failed]);

  // Soonest to expire first, as the server orders them: ten, then all of them.
  const shown = all ? items : items.slice(0, NEEDS_SHOWN);
  const showAll = async () => {
    setAll(true);
    if (!inbox.more || busy) return;
    setBusy(true);
    try {
      await inbox.loadMore();
    } catch {
      // Recorded in the error report; the button stays to try again.
    } finally {
      setBusy(false);
    }
  };
  const left = inbox.total - items.length;

  return (
    <div className="home2">
      <PageTitle kind="home" title="Home" />
      <SettingsNotices />
      <ServerKeyNotices />
      <NewDeviceNotice />
      <FinishSetup />
      {/* The week waits for its daily counts too, so the total never changes under the bars. */}
      <ThisWeek out={out.data} error={out.error} week={week.data ?? (week.loading ? undefined : null)} />
      {reconnects.length > 0 && <Reconnects reconnects={reconnects} />}
      <QuestionsForAgents chosen={chosen} />
      {/* Only when something waits: with nothing to decide, Home goes from the week to your connectors and agents. */}
      {!(inbox.loaded && items.length === 0 && !joining.length) && (
        <section className="hsec" aria-labelledby="h-needs">
          <div className="hsh">
            <h2 id="h-needs">Needs you</h2>
            {inbox.total + joining.length > 0 && <span className="n">{num(inbox.total + (joining.length ? 1 : 0))}</span>}
          </div>
          {items.length > 0 || joining.length > 0 ? (
            <ul className="slist hlist">
              {shown.map((i) => {
                if (i.review?.yours)
                  return (
                    <YoursRow
                      key={i.id}
                      on={i.id === chosen}
                      r={i.review}
                      who={reviewAssistant(i.review)}
                      owner={i.review.owner ?? undefined}
                      me={me.id}
                    />
                  );
                const name = i.who.display_name;
                const purpose = i.request?.purpose ?? i.review?.purpose ?? "";
                // The person is the subject: "Max Fischer wants to see your calendar".
                const what = i.request
                  ? "wants to " + askText(i.request.template_ref, i.request.params, i.request.template_name, i.request.search)
                  : reviewText(i.review!.template, i.review!.effect === "mutation");
                const to = i.request ? paths.request(i.id) : paths.review(i.id);
                // Results from one of several accounts of a kind say which: each account is checked on its own.
                const reviewed = i.review?.account ? inbox.connections.find((c) => c.external_account_label === i.review!.account) : undefined;
                const from = reviewed && many.has(reviewed.connector_slug) ? i.review!.account! : "";
                const line = [i.who.handle && "@" + i.who.handle, from, purpose && `“${purpose}”`].filter(Boolean).join(" · ");
                return (
                  <li key={i.id} className="hrow-li" data-waiting={i.id} data-kind={i.kind}>
                    <Link className={"hrow" + (i.id === chosen ? " on" : "")} to={to} title={purpose ? `“${purpose}”` : undefined} aria-current={i.id === chosen ? "true" : undefined}>
                      {/* The person's initial; the badge says it is their agent asking, or a result to check. */}
                      <span className="face">
                        <Avatar id={i.who.id} name={name} />
                        {i.review ? (
                          <span className={"face-b" + (i.review.effect === "mutation" ? " act" : "")} aria-hidden="true">
                            <Icon name={i.review.effect === "mutation" ? "send" : "status"} />
                          </span>
                        ) : (
                          <span className="face-b agent" aria-hidden="true">
                            <AgentFace brand={brandOfMaker(i.request?.agent_maker)} color={colorFor(i.who.id)} />
                          </span>
                        )}
                      </span>
                      <span className="t">
                        <span className="t1">
                          <b>{name}</b> {what}
                        </span>
                        {line && <span className="t2">{line}</span>}
                      </span>
                      <Due at={i.expires} />
                    </Link>
                  </li>
                );
              })}
              {(!all ? items.length > NEEDS_SHOWN || inbox.more : inbox.more) && (
                <li className="grp-more-li">
                  <button type="button" className="grp-more" data-show-all onClick={showAll} disabled={busy}>
                    {!all ? `Show all ${num(inbox.total)}` : left > 0 ? `Show more · ${num(left)} not shown yet` : "Show more"}
                  </button>
                </li>
              )}
              {all && !inbox.more && items.length > NEEDS_SHOWN && (
                <li className="grp-more-li">
                  <button type="button" className="grp-more" onClick={() => setAll(false)}>
                    Show fewer
                  </button>
                </li>
              )}
              {joining.length > 0 && <JoiningRow names={joining} />}
            </ul>
          ) : inbox.failed ? (
            <Notice>Couldn’t check what needs you. Trying again.</Notice>
          ) : (
            <SkRows n={2} />
          )}
        </section>
      )}
      {/* Each section appears as its own data arrives. A guest has no agents: connecting one needs an account. */}
      <div className={guest ? "hduo one" : "hduo"}>
        <Connectors out={out.data} />
        {!guest && <Agents credentials={credentials} />}
      </div>
      {!guest && <Developers />}
    </div>
  );
}

/** Embassy's addition (D222): the developer portal, for whoever has saved a connector here. */
function Developers() {
  const { setup } = useReady();
  if (!setup.developers || !setup.developer) return null;
  return (
    <section className="hsec" aria-labelledby="h-developers">
      <div className="hsh">
        <h2 id="h-developers">Custom connectors</h2>
      </div>
      <div className="slist hcard">
        <Link className="hrow" to="/app/developers" data-developers>
          <Tile icon="plug" className="lead soft" />
          <span className="t">
            <span className="t1">
              <b>Your connectors</b>
            </span>
            <span className="t2">Make and edit connectors for services of your own</span>
          </span>
          <Icon name="chevron" className="hchev" />
        </Link>
      </div>
    </section>
  );
}

/**
 * When a decision is due: "Decide by 17:40" in red within a day, else
 * "Decide by tomorrow 17:40" or "Decide by Thu 13:00" in grey.
 */
function Due({ at }: { at: string }) {
  const soon = new Date(at).getTime() - Date.now() < DAY;
  return (
    <span className={"hdue" + (soon ? " soon" : "")} title={decideBy(at)}>
      Decide by {when(at)}
    </span>
  );
}

/**
 * One of your agents waiting for you to confirm one use of a permission you
 * hold (Ask me): its mark with a tick, "ChatGPT asks you first", and whose
 * data it is. The page opens the same result check as anyone else's.
 */
function YoursRow({ r, who, owner, me, on }: { r: ReviewItem; who: { id?: string; name: string }; owner?: { id: string; display_name: string }; me: string; on: boolean }) {
  const mutation = r.effect === "mutation";
  const whose = !owner ? "" : owner.id === me ? "your " : possessive(owner.display_name) + " ";
  const line = whose ? "In " + whose + thingOf(reviewConnector(r)) : capital(plainName(r.template, "") || "One use to confirm");
  return (
    <li className="hrow-li" data-waiting={r.review_id} data-kind="review" data-yours>
      <Link className={"hrow" + (on ? " on" : "")} to={paths.review(r.review_id)} title={r.purpose ? `“${r.purpose}”` : undefined} aria-current={on ? "true" : undefined}>
        <span className="face">
          <Agent color={colorFor(who.id ?? me)} />
          <span className={"face-b" + (mutation ? " act" : "")} aria-hidden="true">
            <Icon name={mutation ? "send" : "status"} />
          </span>
        </span>
        <span className="t">
          <span className="t1">
            <b>{who.name}</b> asks you first
          </span>
          <span className="t2">{line}</span>
        </span>
        <Due at={r.expires_at} />
      </Link>
    </li>
  );
}

/**
 * One note per sign-in that needs signing in again, above Needs you: the
 * account is yours to fix, so it says what waits on it.
 */
function Reconnects({ reconnects }: { reconnects: Connection[] }) {
  const inbox = useInbox();
  return (
    <div className="hnotes">
      {bySignIn(reconnects).map((s) => {
        const c = s.services[0]!;
        const slugs = new Set(s.services.map((x) => x.connector_slug));
        const waiting = inbox.requests.filter((r) => slugs.has(r.connector_slug)).length;
        return (
          <div className="hnote" key={s.key} data-reconnect={c.id}>
            <AccountTile slug={c.connector_slug} name={c.connector_display_name} size="lg" />
            <span className="t">
              <span className="t1">
                <b>Sign in to {providerName(c)} again</b>
              </span>
              <span className="t2">{[waiting > 0 && `${plural(waiting, "request waits", "requests wait")} until you do`, s.label].filter(Boolean).join(" · ")}</span>
            </span>
            <Link className="b sm" to={paths.connections()} aria-label={`Reconnect ${c.connector_display_name}, ${c.external_account_label}`}>
              Reconnect
            </Link>
          </div>
        );
      })}
    </div>
  );
}

/** For admins, the names of the people waiting to join this server (D146); none for anyone else. */
function useJoining() {
  const { setup } = useReady();
  const admin = useLoad(async () => (setup.admin ? await api<AdminData>("/v1/admin") : null), [setup.admin]);
  return (admin.data?.people ?? []).filter((p) => p.approval === "pending").map((p) => p.name || p.email);
}

/** One row for everyone waiting to join, at the end of Needs you: it opens People. */
function JoiningRow({ names }: { names: string[] }) {
  const who = names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${num(names.length - 2)} others` : joinAnd(names);
  return (
    <li className="hrow-li" data-joining>
      <Link className="hrow" to="/app/admin/people">
        <Tile icon="users" className="lead soft" />
        <span className="t">
          <span className="t1">
            <b>{who}</b> {names.length === 1 ? "wants" : "want"} to join this server
          </span>
          <span className="t2">You’re an admin · approve or decline</span>
        </span>
      </Link>
    </li>
  );
}

/**
 * This week's uses of your data: the total, how many came through share
 * links, what was stopped, and a bar a day. With daily counts the total is the
 * bars' sum. `week` is undefined while it loads and null if it failed. The
 * whole of it opens Activity. It names nobody: who used what is Activity's
 * (2026-11-03; "by Max and Riley" before).
 */
function ThisWeek({ out, error, week }: { out?: DirectionData; error: string; week: Week | null | undefined }) {
  const t = out && week !== undefined ? weekTotals(out, week) : null;
  const bars = week ? weekBars(week) : null;
  const links = t ? throughLinks(t.links, "owner") : "";
  if (!t) return error ? <Notice tone="error">{error}</Notice> : <SkWeek />;
  const line = [
    t.total > 0 ? "" : "Nobody used what you share this week",
    links,
  ].filter(Boolean);
  return (
    <Link className={"home-hero" + (t.total ? "" : " zero")} to={paths.activity()} aria-labelledby="h-week" data-week>
      <span className="hero-t">
        <h2 id="h-week">This week</h2>
        <span className="hn">
          {num(t.total)}
          <small>{t.total === 1 ? "time your data was used" : "times your data was used"}</small>
        </span>
        {(line.length > 0 || t.stopped > 0) && (
          <span className="hu">
            {line.join(" · ")}
            {t.stopped > 0 && (
              <>
                {line.length > 0 && " · "}
                <em className="amb-t" data-stopped>
                  {num(t.stopped)} stopped
                </em>
              </>
            )}
          </span>
        )}
      </span>
      {bars && (
        <WeekBars
          values={bars.map((b) => b.n)}
          days={bars.map((b) => longWeekday(b.d).slice(0, 1))}
          label={"Uses per day this week: " + bars.map((b) => `${longWeekday(b.d)} ${num(b.n)}`).join(", ")}
        />
      )}
    </Link>
  );
}

/** Home shows this many connectors and agents; See all opens the rest. */
const SHOWN = 3;

/**
 * The foot of a Home card: the first step, and See all only when the card is
 * capped, that is when its page lists more than the card shows.
 */
function Foot({ add, to, label, shown, total }: { add: string; to: string; label: string; shown: number; total: number }) {
  return (
    <div className="hfoot">
      <Link className="hadd" to={add}>
        <Tile icon="plus" className="lead dash" />
        {label}
      </Link>
      {total > shown && (
        <Link className="hall" to={to} data-see-all>
          See all {num(total)}
        </Link>
      )}
    </div>
  );
}

/**
 * Your connectors, a row per sign-in (D156), those that need signing in again
 * first: the first three, then Add a connector and See all.
 */
function Connectors({ out }: { out?: DirectionData }) {
  const connections = useAccounts(out);
  const all = listedSignIns((connections ?? []).filter((c) => !isBuiltIn(c.connector_slug)));
  const signIns = all
    .map((s) => ({ s, c: firstOf(s) }))
    // A disconnected one is gone (D235); one paused by the admin or being cleaned up stays on the Connectors page only.
    .filter(({ c }) => c.status === "connected" || needsReconnect(c))
    .sort((a, b) => Number(needsReconnect(b.c)) - Number(needsReconnect(a.c)));
  return (
    <section className="hsec" aria-labelledby="h-accounts">
      <div className="hsh">
        <h2 id="h-accounts">Connectors</h2>
      </div>
      {!connections ? (
        <SkRows n={2} tile />
      ) : !signIns.length ? (
        <Empty
          title="No connectors yet"
          icon="plug"
          action={
            <Link className="b sm tint" to={paths.connections() + "?add=1"} data-add-account>
              Add
            </Link>
          }
        >
          Share Google or your location.
        </Empty>
      ) : (
        <div className="slist hcard">
          {signIns.slice(0, SHOWN).map(({ s, c }) => {
            const name = providerName(c);
            const fix = needsReconnect(c) ? "Sign in again" : c.status === "connected" ? "" : "Disconnected";
            const device = isLocationDevice(c.connector_slug);
            return (
              <Link className="hrow" key={s.key} to={paths.connection(c.id)} data-account={c.id}>
                <AccountTile slug={c.connector_slug} name={c.connector_display_name} warn={!!fix} size="lg" />
                <span className="t">
                  <span className="t1">
                    <b>{device ? name : s.label}</b>
                  </span>
                  <span className="t2">{device ? "From " + s.label : providerLine(s.services, name)}</span>
                  {limitsLine(s.services) && (
                    <span className="t2" data-connector-limits>
                      {limitsLine(s.services)}
                    </span>
                  )}
                </span>
                {fix && <Status tone="amb">{fix}</Status>}
              </Link>
            );
          })}
          <Foot add={paths.connections() + "?add=1"} to={paths.connections()} label="Add a connector" shown={Math.min(signIns.length, SHOWN)} total={all.length} />
        </div>
      )}
    </section>
  );
}

/** Your agents, the most recently used first: the first three, then Connect an agent and See all. */
function Agents({ credentials }: { credentials: { data?: Credential[]; error: string } }) {
  const live = liveAssistants(credentials.data ?? []).sort((a, b) => (b.last_used_at ?? "").localeCompare(a.last_used_at ?? ""));
  return (
    <section className="hsec" aria-labelledby="h-assistants">
      <div className="hsh">
        <h2 id="h-assistants">Agents</h2>
      </div>
      {!credentials.data ? (
        credentials.error ? (
          <Notice tone="error">{credentials.error}</Notice>
        ) : (
          <SkRows n={2} />
        )
      ) : !live.length ? (
        <Empty
          title="No agents yet"
          icon="bot"
          action={
            <Link className="b sm tint" to={paths.agents()}>
              Connect
            </Link>
          }
        >
          Claude, ChatGPT or another agent.
        </Empty>
      ) : (
        <div className="slist hcard">
          {live.slice(0, SHOWN).map((c) => (
            <Link className="hrow" key={c.id} to={hasAccountAccess(c) ? paths.assistant(c.id) : paths.agents()} data-assistant={c.id}>
              <AgentFace brand={brandOfAgent(c)} color={colorFor(c.id)} />
              <span className="t">
                <span className="t1">
                  <b>{assistantName(c)}</b>
                </span>
                <span className="t2">
                  {c.last_used_at ? "Last used " + ago(c.last_used_at) : "Never used"}
                  {c.takes_questions && " · Takes questions"}
                </span>
              </span>
            </Link>
          ))}
          <Foot add={paths.agents()} to={paths.agents()} label="Connect an agent" shown={Math.min(live.length, SHOWN)} total={credentials.data?.length ?? 0} />
        </div>
      )}
    </section>
  );
}

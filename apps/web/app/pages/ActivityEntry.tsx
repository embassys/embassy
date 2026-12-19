// One use from Activity on its own page (D173), as in the native app: who
// did what as its title, when, why nothing was shared when it was stopped,
// or that the service approved it itself (Auto, D264) with a way to ask each
// time instead, then what it was under, in the app's own words, and for a
// stop on your data a way to change what they can see. The trace ID and the
// reason code are folded away under "Details for support".
import { useMemo, useState } from "react";
import { api, query } from "../api";
import { brand } from "../brand";
import { capability, capital, DAY, fieldLabel, firstName, sameDay, serviceName, time } from "../format";
import { accountChangeText, denialText, failedUpstream, longWeekday, plainName, usedPhrase } from "../plain";
import { Link, paths, useSearchParam } from "../router";
import { credentialsLoad, useQueryLoad } from "../../start/queries";
import { useGuest, useLoad, useReady, useSession } from "../session";
import { isAccountChange, viaLink, type AccessEntry } from "../types";
import { Avatar, FormError, Loading, Notice, useSubmit } from "../ui/bits";
import { Icon } from "../ui/icons";
import { limitSummary } from "../ui/Scope";
import { SupportDetails } from "../ui/SupportDetails";
import { contextOf, whoOf, type Role } from "./Activity";
import { cachedDirection } from "./model";
import { scopeOf } from "./rows";

/** One use, found by its address; or (`use`) by what the list beside it already knows. */
export function ActivityEntryPage({ trace, use }: { trace: string; use?: { role: Role; grant: string; at: string } }) {
  const { setup, me } = useReady();
  const { version } = useSession();
  const guest = useGuest();
  const [roleHere] = useSearchParam("role", "owner");
  const [grantHere] = useSearchParam("grant", "");
  const [atHere] = useSearchParam("at", "");
  const [role, grant, at] = use ? [use.role, use.grant, use.at] : [roleHere, grantHere, atHere];
  const r: Role = role === "requester" ? "requester" : "owner";
  const dir = r === "owner" ? "out" : "in";
  // Activity has no single-entry address, so the entry is found again in the
  // log of its permission, within a second of when it happened.
  const entry = useLoad(async () => {
    const moment = new Date(at).getTime();
    const window = Number.isFinite(moment)
      ? { since: new Date(moment - 1000).toISOString(), until: new Date(moment + 1000).toISOString() }
      : {};
    const rows = await api<AccessEntry[]>("/v1/access-log" + query({ role: r, grant_id: grant, limit: 200, ...window }));
    return rows.find((x) => x.trace_id === trace) ?? null;
  }, [trace, r, grant, at]);
  const perms = useLoad(() => cachedDirection(dir, version), [dir, version]);
  const credentials = useQueryLoad(credentialsLoad(guest));
  const ctx = useMemo(() => contextOf(perms.data, credentials.data, me.id), [perms.data, credentials.data, me.id]);
  const back = (
    <Link className="back-lnk" to={paths.activity() + (r === "requester" ? "?role=requester" : "")}>
      <Icon name="back" />
      Activity
    </Link>
  );
  if (entry.data === undefined) return <div className="narrow wide detail">{back}{entry.error ? <Notice tone="error">{entry.error}</Notice> : <Loading />}</div>;
  const e = entry.data;
  if (!e)
    return (
      <div className="narrow wide detail">
        {back}
        <Notice>This use is no longer in Activity.</Notice>
      </div>
    );
  const allowed = e.outcome === "ok";
  // A failure at the service is not a stop: nothing about the permission prevented it.
  const failed = failedUpstream(e);
  const perm = ctx.perms.get(e.grant_id);
  const who = whoOf(e, r, ctx);
  const change = isAccountChange(e);
  const headline = change
    ? accountChangeText(e, r, perm?.person.display_name)
    : `${who.name} ${allowed ? usedPhrase(e, perm?.g.template, r) : failed ? "did not go through" : "was stopped"}`;
  const limit = perm ? limitSummary(scopeOf(perm.g, dir), setup) : "";
  const agent = r === "requester" ? who.name : "";
  const first = perm ? firstName(perm.person.display_name) : "";
  return (
    <div className="narrow wide detail">
      {back}
      <div className="pd entry-page en2">
        <div className="pd-h">
          {allowed || change ? (
            <Avatar id={who.id} name={r === "requester" ? who.other ?? who.name : who.name} />
          ) : (
            <span className="entry-mark ref" aria-hidden="true">
              <Icon name="alert" />
            </span>
          )}
          <div className="t">
            <h1 className="nm">{capital(headline)}</h1>
            <span className="sub">{onDay(new Date(e.occurred_at))}</span>
          </div>
        </div>

        {!allowed && (
          <div className="hnote" data-entry-stopped>
            <span className="t">
              <b>Nothing was shared.</b> {denialText(e)}
            </span>
          </div>
        )}

        {allowed && e.auto_approval && <AutoApproved e={e} />}

        <dl className="box facts">
          {limit && (
            <div>
              <dt>What</dt>
              <dd>{limit}</dd>
            </div>
          )}
          {e.fields_returned.length > 0 && (
            <div>
              <dt>Parts</dt>
              <dd>{e.fields_returned.map((f) => fieldLabel(setup, f, e.connector_slug ?? "")).join(", ")}</dd>
            </div>
          )}
          {e.account && (
            <div>
              <dt>Account</dt>
              <dd data-use-account>{e.account}</dd>
            </div>
          )}
          {r === "requester" && who.other && (
            <div>
              <dt>From</dt>
              <dd>{who.other}</dd>
            </div>
          )}
          {agent && (
            <div>
              <dt>Agent</dt>
              <dd>{agent}</dd>
            </div>
          )}
          {viaLink(e) ? (
            <div>
              <dt>Through</dt>
              <dd>
                <Link to={paths.links("out")}>A share link</Link>
              </dd>
            </div>
          ) : (
            perm && (
              <div>
                <dt>Permission</dt>
                <dd>
                  <Link to={paths.permission(dir, perm.g.grant_id)}>{plainName(perm.g.template, perm.g.template_name, perm.g.search)}</Link>
                </dd>
              </div>
            )
          )}
          {e.connector_slug && (
            <div>
              <dt>{r === "owner" ? "Service" : "Information"}</dt>
              <dd>{r === "owner" ? serviceName(e.connector_slug) : capability(e.connector_slug)}</dd>
            </div>
          )}
        </dl>

        {!allowed && !failed && r === "owner" && perm && !perm.self && (
          <Link className="pp-end en-change" to={paths.permission(dir, perm.g.grant_id)} data-entry-change>
            Change what {first} can see
          </Link>
        )}

        <SupportDetails
          items={[
            ["Time", e.occurred_at],
            ["Trace ID", e.trace_id],
            ["Reason code", e.denial_reason ?? ""],
          ]}
        />
      </div>
    </div>
  );
}

/**
 * A use the service approved itself, its tool set to Auto (D264): why, and a
 * way to have that agent ask each time from now on.
 */
function AutoApproved({ e }: { e: AccessEntry }) {
  const submit = useSubmit();
  const [asking, setAsking] = useState(false);
  const auto = e.auto_approval!;
  const name = brand().name;
  const canStop = !!e.credential_id && !!e.connection_id;
  const stop = () =>
    void submit.run(async () => {
      await api(
        `/v1/credentials/${encodeURIComponent(e.credential_id!)}/tools/${encodeURIComponent(e.connection_id!)}/${encodeURIComponent(auto.tool_id)}`,
        "PUT",
        { state: "ask" },
      );
      setAsking(true);
    });
  return (
    <div className="hnote" data-entry-auto={auto.tool_id}>
      <span className="t">
        <b>Approved by {name}.</b> {auto.note}.
        {asking && <> {name} will ask you next time.</>}
      </span>
      {canStop && !asking && (
        <button type="button" className="b sm tint" disabled={submit.busy} onClick={stop} data-entry-auto-stop>
          Don’t auto-approve this again
        </button>
      )}
      <FormError error={submit.error} />
    </div>
  );
}

/** "Today at 12:04", "Yesterday at 09:30", "Monday 3 Nov at 18:20". */
function onDay(d: Date) {
  const word = sameDay(d, new Date()) ? "Today" : sameDay(d, new Date(Date.now() - DAY)) ? "Yesterday" : longWeekday(d) + " " + d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${word} at ${time(d)}`;
}

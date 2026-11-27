// A week or two of use for one person or permission: a small chart and a
// digest by day. Built from Activity, which never holds the data itself.
import { useMemo, useState } from "react";
import {api, query } from "../api";
import { day, DAY, fieldsText, num, sameDay, time, weekday } from "../format";
import { useInbox } from "../App";
import { accountChangeNote, accountChangeText, denialText, failedUpstream, usedPhrase } from "../plain";
import { Link, paths } from "../router";
import { useLoad, useReady } from "../session";
import { isAccountChange, type AccessEntry } from "../types";
import { Loading } from "../ui/bits";
import { AccountsLine } from "../ui/entities";
import { countDays, dayCount, daysSince, loadDays, manyAccountKinds } from "./model";

/** The latest uses read for the digest. */
const LIMIT = 200;

/** What happened, in plain words: "read 9 calendar events", "was stopped". */
const verb = (e: AccessEntry, template: string | undefined, role: "owner" | "requester") => usedPhrase(e, template, role);

export function ActivityPanel({
  role,
  counterpart,
  grant,
  templates,
  subject,
  span = 14,
  cap,
}: {
  role: "owner" | "requester";
  counterpart?: string;
  grant?: string;
  /** Each permission's template reference, by grant. */
  templates: Map<string, string>;
  subject: (e: AccessEntry) => string;
  /** Days shown: a week on a person page, two on a permission page. */
  span?: number;
  /** At most this many uses under the chart, with no Show earlier days: the page links to all of them. */
  cap?: number;
}) {
  const { setup } = useReady();
  const inbox = useInbox();
  const many = useMemo(() => manyAccountKinds(inbox.connections), [inbox.connections]);
  const since = daysSince(span);
  const log = useLoad(
    () => api<AccessEntry[]>("/v1/access-log" + query({ role, counterpart, grant_id: grant, since: since.toISOString(), limit: LIMIT })),
    [role, counterpart, grant],
  );
  // A permission's daily counts come from the server, whole; a person's from the latest uses.
  const counted = useLoad(() => (grant && !counterpart ? loadDays(role, span, grant) : Promise.resolve(null)), [role, grant, counterpart, span]);
  const [filter, setFilter] = useState<"all" | "refused">("all");
  const [days, setDays] = useState(3);
  const entries = log.data;
  // Grouped by day in one pass.
  const byDay = useMemo(() => {
    const map = new Map<string, AccessEntry[]>();
    for (const e of entries ?? []) {
      if (filter !== "all" && e.outcome === "ok") continue;
      const key = new Date(e.occurred_at).toDateString();
      const list = map.get(key);
      if (list) list.push(e);
      else map.set(key, [e]);
    }
    return map;
  }, [entries, filter]);
  if (!entries || (counted.data === undefined && !counted.error)) return log.error ? <p className="none">{log.error}</p> : <Loading />;
  const whole = counted.data?.days ?? null;
  const bars = whole ?? countDays(entries, since, span);
  const max = Math.max(1, ...bars.map((b) => b.ok + b.refused));
  const ok = bars.reduce((n, b) => n + b.ok, 0);
  const refused = bars.reduce((n, b) => n + b.refused, 0);
  const dayKeys = [...byDay.keys()];
  return (
    <>
      <div className="grp chartc">
        <div className="chart14">
          <div className="nums">
            <span>
              <b>{num(ok)}</b> {ok === 1 ? "use" : "uses"}
            </span>
            {refused > 0 && (
              <span className="rf">
                <b>{num(refused)}</b> stopped
              </span>
            )}
            <span>{span === 7 ? "this week" : `last ${span} days`}{!whole && entries.length >= LIMIT ? ` (latest ${LIMIT})` : ""}</span>
          </div>
          <div className={"bars" + (span === 7 ? " week" : "")} role="img" aria-label={`Uses per day over the last ${span} days: ${bars.map((b) => num(b.ok)).join(", ")}`}>
            {bars.map((b) => (
              <Bar key={b.d.toISOString()} total={(b.ok + b.refused) / max} refused={b.ok + b.refused ? b.refused / (b.ok + b.refused) : 0} />
            ))}
          </div>
          <div className="axis">
            <span>{day(since)}</span>
            <span>Today</span>
          </div>
        </div>
        {refused > 0 && (
          <div className="seg view-seg small" role="group" aria-label="Show">
            <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
              Everything
            </button>
            <button type="button" aria-pressed={filter === "refused"} onClick={() => setFilter("refused")}>
              Stopped only
            </button>
          </div>
        )}
      </div>
      {dayKeys.length ? (
        dayKeys.slice(0, days).map((key, k) => {
          const before = dayKeys.slice(0, k).reduce((n, x) => n + byDay.get(x)!.length, 0);
          const list = cap === undefined ? byDay.get(key)! : byDay.get(key)!.slice(0, Math.max(0, cap - before));
          if (!list.length) return null;
          const d = new Date(key);
          return (
            <div className="dg" key={key}>
              <div className="dg-h">
                <b>{sameDay(d, new Date()) ? "Today" : sameDay(d, new Date(Date.now() - DAY)) ? "Yesterday" : `${weekday(d)} ${day(d)}`}</b>
                {/* Uses and stopped attempts apart, as in the headline; an account added or removed is never counted. */}
                {dayCount(list) && <span data-day-count>{dayCount(list)}</span>}
              </div>
              <ul className="acts">
                {list.map((e, i) =>
                  isAccountChange(e) ? (
                    <li key={e.trace_id + i} className="change" data-outcome={e.action}>
                      <span className="when">{time(new Date(e.occurred_at))}</span>
                      <span className="m">
                        <b>{accountChangeText(e, role)}</b>
                        <span>{accountChangeNote(e, role)}</span>
                      </span>
                      <span className="go-col" />
                    </li>
                  ) : (
                  <li key={e.trace_id + i} className={(e.outcome === "ok" ? "" : "ref") + " linked"}>
                    <span className="when">{time(new Date(e.occurred_at))}</span>
                    <span className="m">
                      <b>
                        {subject(e)} <em>{verb(e, templates.get(e.grant_id), role)}</em>
                      </b>
                      {e.outcome !== "ok" ? (
                        // Stopped starts the line under the sentence, like every row's status.
                        <span className="stop-line">
                          <span className="flag" data-stopped>
                            {failedUpstream(e) ? "Failed" : "Stopped"}
                          </span>{" "}
                          {denialText(e)} Nothing was shared.
                        </span>
                      ) : (
                        <>
                          {/* A permission's page lists what each use returned; a person's week stays short. */}
                          {span > 7 && e.action !== "execute" && e.fields_returned.length > 0 && (
                            <span>{fieldsText(setup, e.fields_returned, e.connector_slug ?? "")}</span>
                          )}
                          {/* Which of your accounts it read, when you have more than one of its kind. */}
                          {e.account && many.has(e.connector_slug ?? "") && (
                            <span className="acct-from" data-use-account title={e.account}>
                              <AccountsLine accounts={[{ id: e.account, label: e.account, slug: e.connector_slug ?? "", name: e.account }]} />
                            </span>
                          )}
                        </>
                      )}
                    </span>
                    <span className="go-col">
                      <Link className="stretch" to={paths.entry(role, e)} aria-label={`${subject(e)}, ${time(new Date(e.occurred_at))}: details`}>
                        <span className="go" aria-hidden="true" />
                      </Link>
                    </span>
                  </li>
                  ),
                )}
              </ul>
            </div>
          );
        })
      ) : (
        <p className="none">No use in the last {span} days.</p>
      )}
      {cap === undefined && dayKeys.length > days && (
        <button type="button" className="lnk more-lnk" onClick={() => setDays(days + 7)}>
          Show earlier days
        </button>
      )}
    </>
  );
}

function Bar({ total, refused }: { total: number; refused: number }) {
  // Heights go through the CSSOM: the app's CSP allows no style attributes.
  const set = (el: HTMLElement | null, h: number) => el && (el.style.height = Math.round(h * 100) + "%");
  return (
    <span className="bar">
      <i ref={(el) => { set(el, total); }}>{refused > 0 && <u ref={(el) => { set(el, refused); }} />}</i>
    </span>
  );
}

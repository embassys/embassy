// The request card: what the requester would get, or what their agent would
// do, as one headline; the action itself for a write; then the rows the owner
// sets on approval, and what approving does when it does more than share.
import type { ReactNode } from "react";
import { brand } from "../../brand";
import { capital, kindIcon } from "../../format";
import { askText, docWriteWords, joinAnd } from "../../plain";
import { WhichEmails } from "../../ui/Search";
import { WhichDocuments } from "../../ui/Docs";
import { fill, wordsOf } from "../../catalog";
import { Icon } from "../../ui/icons";
import { requestThing } from "../assistants";
import { noun } from "../preview";
import type { Sheet } from "./sheet";
import { MissingAccount } from "./account-choice";
import { ActionTimes, ChangeAction, FirstAction } from "./action";
import { DocWritePart } from "./document";
import { Limits } from "./read";
import { CardTerms } from "./Terms";
import { askedDatesWords } from "../searchWindow";

/** A search in a few plain words fits the headline; anything else is drawn as its chips. */
const plainSearch = (q: string) => /^[\p{L}\p{N} '’.-]{1,60}$/u.test(q.trim()) && !/\b(OR|AND|NOT)\b/.test(q);

/** The card's headline, with the request's own limits in bold. */
function Headline({ s }: { s: Sheet }) {
  const { r, kind, mutation, located, busy, search, docSearch, windowLabel, rangeLabel, to } = s;
  if (located) return <>Where you are now</>;
  if (mutation) {
    if (kind === "email" && to.length)
      return (
        <>
          Send email <b>as you</b> to <b>{joinAnd(to)}</b>
        </>
      );
    return <>{capital(askText(r.template_ref, r.params, r.template_name, r.search))}</>;
  }
  const lower = (t: string) => t.replace(/^./, (c) => c.toLowerCase());
  const what = busy ? "busy times" : kind === "event" || kind === "email" || kind === "document" ? noun(kind)[1] : requestThing(r);
  const parts: ReactNode[] = [];
  if (search && plainSearch(search))
    parts.push(
      <>
        {" "}
        about <b>“{search}”</b>
      </>,
    );
  if (docSearch && plainSearch(docSearch))
    parts.push(
      <>
        {" "}
        matching <b>“{docSearch}”</b>
      </>,
    );
  // "Events from 30 Oct on" reads as "Your events from 30 Oct on".
  if (rangeLabel) parts.push(<> {lower(rangeLabel.replace(/^Events /, ""))}</>);
  if (windowLabel)
    parts.push(
      <>
        {" "}
        from {/^(Last|Next) /.test(windowLabel) ? "the " : ""}
        <b>{lower(windowLabel)}</b>
      </>,
    );
  // The days a documents or tasks read names itself (D249), which its words do not show.
  const dates = askedDatesWords(r.asked_dates);
  if (dates)
    parts.push(
      <>
        {" "}
        <b data-asked-dates>{dates}</b>
      </>,
    );
  return (
    <>
      Your <b>{what}</b>
      {parts.map((p, i) => (
        <span key={i}>{p}</span>
      ))}
    </>
  );
}

export function WhatTheyGet({ s, askedBy = null }: { s: Sheet; askedBy?: ReactNode }) {
  const { r, first, their, located, mutation, search, docSearch, docWrite, changes, changeKind, scopedAction, approveIds, kind, accountLabel } = s;
  // A search too intricate for the headline keeps its chips under it.
  const chips = (search && !plainSearch(search)) || (docSearch && !plainSearch(docSearch));
  return (
    <section className="card rq-card" aria-labelledby={`sees-${r.id}`} data-anatomy={mutation ? "action" : "read"}>
      {askedBy && <div className="rq-rows rq-asked">{askedBy}</div>}
      <div className="rq-ch">
        <span className="rq-ic" aria-hidden="true">
          <Icon name={mutation && kind === "email" && !changes ? "send" : kindIcon(r.connector_slug)} />
        </span>
        <div className="rq-cht">
          <small>{mutation ? `What ${their} would do` : `What ${first} would get`}</small>
          <h2 id={`sees-${r.id}`}>
            <Headline s={s} />
          </h2>
        </div>
      </div>
      {chips && (
        <div className="rq-chips">
          {search && <WhichEmails search={r.search} query={search} />}
          {docSearch && <WhichDocuments query={docSearch} />}
        </div>
      )}
      <Limits s={s} />
      <FirstAction s={s} />
      <ChangeAction s={s} />
      <ActionTimes s={s} />
      <DocWritePart s={s} />
      <MissingAccount s={s} />
      <CardTerms s={s} />
      {/* What approving does, when it does more than share and the rows above don't say it. */}
      {(docWrite || (mutation && !scopedAction) || (scopedAction && approveIds.length > 1) || located) && (
        <p className="rq-foot req-foot">
          {docWrite
            ? fill(wordsOf(r.template_ref).footer, { requester: first }) ??
              `Approving lets ${their} ${docWriteWords(r.template_ref)} now. Nothing else in your documents changes.`
            : scopedAction
              ? `Approval lets the agent ${kind === "email" ? "send this email" : "add this event"} from the account it names.`
              : mutation
                ? `Approval lets the agent ${changes ? (changeKind === "email" ? "make this change to your emails" : r.params.delete === true ? "delete this event" : "change this event") : kind === "email" ? "send this email" : kind === "event" ? "add this event" : "do this"}. It does not do it immediately.`
                : `Each time ${their} asks, ${brand().name} asks ${accountLabel || "your device"} where you are. Nothing is kept between asks.`}
        </p>
      )}
    </section>
  );
}

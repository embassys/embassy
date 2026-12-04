// An action to approve: an email to send or an event to add, drawn as it would
// be sent or sit in the calendar.
import { useEffect, useRef } from "react";
import { dayIn, hourIn, knownZone, paramFacts } from "../../format";
import { changeLines } from "../../plain";
import { Icon } from "../../ui/icons";
import { ExampleCard } from "./read";
import { Files } from "../Records";
import type { Sheet } from "./sheet";

/**
 * The action approving lets the agent take: the first message as it would be
 * sent, the event as it would sit in the calendar, or any other action's
 * values, with when it happens.
 */
export function FirstAction({ s }: { s: Sheet }) {
  const { r, mutation, docWrite, changes, eventAction, scopedAction, approveIds, kind, rows, firstParams } = s;
  if (!mutation || docWrite || changes) return null;
  const now = scopedAction && approveIds.length <= 1;
  const thing = kind === "email" ? "message" : kind === "event" ? "event" : "action";
  const when = now ? (kind === "email" ? "Sent when you approve" : kind === "event" ? "Added when you approve" : "Done when you approve") : "";
  const shown = rows.filter((x) => x.asked);
  const body = shown.find((x) => x.p.roles.some((role) => role === "body" || role === "description"));
  const attachments = Array.isArray(firstParams.attachments) && firstParams.attachments.length > 0 ? firstParams.attachments : null;
  return (
    <div className="rq-first" data-first-action>
      <div className="rq-fh">
        <b>{scopedAction ? `The first ${thing}` : `The ${thing}`}</b>
        {when && <span>{when}</span>}
      </div>
      {eventAction ? (
        <EventDay params={firstParams} />
      ) : (
        <>
          <dl className="rq-fl">
            {shown
              .filter((x) => x !== body && !(attachments && x.p.roles.includes("attachments")))
              .map((x) => (
                <div key={x.p.label}>
                  <dt>{x.p.label}</dt>
                  <dd>{x.value}</dd>
                </div>
              ))}
          </dl>
          {body && <p className="rq-fb">{body.value}</p>}
          {attachments && <Files value={attachments} attachmentHref={(i) => `/v1/requests/${r.id}/attachments/${i}`} />}
        </>
      )}
    </div>
  );
}

/**
 * A change to or deletion of an event the owner already has (D261): what it
 * does, then the event, read from the chosen account as it is now and shown
 * only to the owner.
 */
export function ChangeAction({ s }: { s: Sheet }) {
  const { r, changes, targets, waiting, loaded } = s;
  const lines = changes ? changeLines(r.template_ref, r.params) : null;
  if (!lines) return null;
  return (
    <div className="rq-first" data-change-action>
      <div className="rq-fh">
        <b>{lines.action}</b>
      </div>
      {lines.rows.length > 0 && (
        <dl className="rq-fl">
          {lines.rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="req-results" data-change-targets>
        {waiting ? (
          <p className="pp-foot" role="status">
            Loading what it changes…
          </p>
        ) : (
          targets.map((x, i) => <ExampleCard key={i} kind="event" result={x} />)
        )}
      </div>
      {!waiting && (
        <p className="pp-foot">
          {targets.length ? "This event in your account as it is now, shown only to you." : loaded?.note ?? "What it changes could not be loaded."}
        </p>
      )}
    </div>
  );
}

/**
 * An action's times are shown in the reader's format; the exact values stay
 * on the page so the consent can be checked exactly.
 */
export function ActionTimes({ s }: { s: Sheet }) {
  const { r, mutation } = s;
  return (
    <>
      {mutation &&
        paramFacts(r.params)
          .filter((f) => f.datetime)
          .map((f) => <time key={f.label} dateTime={f.datetime} hidden />)}

    </>
  );
}

const HOUR = 44;

/**
 * The event an assistant would add, as it would sit in the day: an hour
 * before and after it, and the event as a block over its time. Other events
 * on that day are not read for a request, so the block stands alone.
 */
export function EventDay({ params }: { params: Record<string, unknown> }) {
  const start = typeof params.start === "string" ? new Date(params.start) : null;
  const end = typeof params.end === "string" ? new Date(params.end) : null;
  const block = useRef<HTMLDivElement>(null);
  const valid = !!start && !!end && !isNaN(start.getTime()) && !isNaN(end.getTime());
  // The day as it will be in the event's own zone, which is named above it;
  // without a zone the browser knows, the reader's own.
  const timeZone = knownZone(params.timezone);
  const atHour = (d: Date) => hourIn(d, timeZone);
  const from = valid ? Math.max(0, Math.floor(atHour(start!)) - 1) : 0;
  const to = valid ? Math.min(24, Math.max(from + 3, Math.ceil(atHour(end!) + (dayIn(end!, timeZone) !== dayIn(start!, timeZone) ? 24 : 0)) + 1)) : 0;
  useEffect(() => {
    // Through the CSSOM: the app's CSP allows no style attributes.
    if (!block.current || !valid) return;
    const top = (atHour(start!) - from) * HOUR;
    const length = Math.max(0.5, (end!.getTime() - start!.getTime()) / 3_600_000) * HOUR;
    block.current.style.top = top + "px";
    block.current.style.height = Math.max(56, Math.min(length, (to - from) * HOUR - top) - 2) + "px";
  });
  const text = (k: string) => (typeof params[k] === "string" ? (params[k] as string) : Array.isArray(params[k]) ? (params[k] as string[]).join(", ") : "");
  const guests = Array.isArray(params.attendees) ? (params.attendees as string[]) : text("attendees") ? text("attendees").split(/,\s*/) : [];
  const hm = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone });
  // An hour label, not an instant: drawn as written, in no zone.
  const hour = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return (
    <div className="rq-event" data-event>
      {valid && (
        <>
          <div className="rq-day">
            <b>{start!.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", timeZone })}</b>
            {timeZone && <span data-event-zone>{timeZone}</span>}
          </div>
          <div className="rq-hours" ref={(el) => { if (el) el.style.height = (to - from) * HOUR + "px"; }}>
            {Array.from({ length: to - from }, (_, i) => (
              <span key={i} className="rq-hr">
                {hour(from + i)}
              </span>
            ))}
            <div className="rq-block" ref={block}>
              <b>{text("title") || "Untitled event"}</b>
              <span data-event-time>
                {hm(start!)} – {hm(end!)}
              </span>
              {text("location") && (
                <span>
                  <Icon name="pin" />
                  {text("location")}
                </span>
              )}
            </div>
          </div>
        </>
      )}
      {!valid && <b>{text("title")}</b>}
      <ul className="rq-ev-more">
        {guests.length > 0 && (
          <li className="rq-guests">
            {guests.map((g) => (
              <span key={g} className="rq-at">
                <Icon name="at" />
                {g}
              </span>
            ))}
          </li>
        )}
        {text("description") && (
          <li>
            <Icon name="notes" />
            {text("description")}
          </li>
        )}
        {!text("link") ? (
          <li className="muted">
            <Icon name="cross" />
            No meeting link
          </li>
        ) : (
          <li>
            <Icon name="link" />
            {text("link")}
          </li>
        )}
      </ul>
    </div>
  );
}


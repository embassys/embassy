// A read: the request's own limits, and the preview of what the requester
// would receive now, from the owner's own results or a made-up example.
import { docsHref, OpenInDocs } from "../../ui/OpenInDocs";
import { Icon } from "../../ui/icons";
import { type Kind, type Result } from "../preview";
import type { Sheet } from "./sheet";
import { Linked } from "../../ui/Linked";

/** The request's own limits, under the card's headline. */
export function Limits({ s }: { s: Sheet }) {
  const { otherFilters, byRole, mutation } = s;
  const parts = mutation ? [] : Object.values(byRole);
  return (
    <>
      {mutation && otherFilters.length > 0 && (
        // An action's inputs are drawn above; the exact values stay readable to assistive technology.
        <p className="sr-only">
          {otherFilters.map((f) => (
            <span key={f.label}>
              {f.label} {f.datetime ? <time dateTime={f.datetime}>{f.text}</time> : f.text}.{" "}
            </span>
          ))}
        </p>
      )}
      {!mutation && parts.length + otherFilters.length > 0 && (
        <ul className="rq-lims">
          {parts.map((text) => (
            <li key={text}>{text}</li>
          ))}
          {otherFilters.map((f) => (
            <li key={f.label}>
              {f.label} {f.datetime ? <time dateTime={f.datetime}>{f.text}</time> : f.text}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** What the requester would receive if they asked now, from the owner's own results or a made-up example. */
export function PreviewList({ s }: { s: Sheet }) {
  const { first, kind, loaded, real, waiting, nothing, shown } = s;
  return (
    <div className="rq-now">
      {waiting ? (
        <p className="pp-foot" role="status">
          Loading your results…
        </p>
      ) : nothing ? (
        <div className="xcard muted" data-preview="none">
          {loaded?.note}
        </div>
      ) : (
        <div className="req-results" data-preview={real.length ? "yours" : "example"}>
          {shown.map((x, i) => (
            <ExampleCard key={i} kind={kind} result={x} />
          ))}
        </div>
      )}
      {!waiting && (
        <p className="pp-foot">
          {real.length
            ? "Your own results, with only the parts you share."
            : nothing
              ? `${first} would be told there is nothing to share.`
              : `A made-up example with only the parts you share.${loaded?.outcome === "unavailable" ? " " + notLoaded(loaded.note) : ""}`}
        </p>
      )}
    </div>
  );
}

/** One result as the requester would receive it, with only the shared parts. */
export function ExampleCard({ kind, result }: { kind: Kind; result: Result }) {
  const p = result.parts;
  const empty = !Object.keys(p).length;
  if (empty) return <div className="xcard muted">Nothing would be shared.</div>;
  if (kind === "email")
    return (
      <div className="xcard">
        {(p.sender || p.date) && (
          <div className="xm">
            {p.sender && (
              <span className="ini" aria-hidden="true">
                <Icon name={p.sender.includes("@") ? "at" : "globe"} />
              </span>
            )}
            <span>
              {p.sender && <b>{p.sender}</b>}
              {p.date && <small>{p.date}</small>}
            </span>
          </div>
        )}
        {(p.to || p.cc) && <small className="xs">To {[p.to, p.cc].filter(Boolean).join(", ")}</small>}
        {p.subject && <b className="xt">{p.subject}</b>}
        {(p.body || p.snippet) && <p className="xb"><Linked text={(p.body ?? p.snippet)!} /></p>}
        {p.attachments && (
          <span className="xa">
            <Icon name="file" />
            {p.attachments}
          </span>
        )}
      </div>
    );
  if (kind === "contact")
    return (
      <div className="xcard">
        <dl className="xr">
          {(
            [
              ["Name", p.name],
              ["Email address", p.address],
              ["Phone number", p.phone],
              ["Sharing handle", p.handle],
            ] as const
          )
            .filter(([, v]) => v)
            .map(([label, v]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
      </div>
    );
  if (kind === "event" || kind === "availability") {
    const [start, end] = result.span ?? [];
    const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return (
      <div className="xcard">
        <div className="xe">
          {start && (
            <span className="tile-date" aria-hidden="true">
              <small>{start.toLocaleDateString(undefined, { weekday: "short" }).toUpperCase()}</small>
              <b>{start.getDate()}</b>
            </span>
          )}
          <span>
            <b className="xt">{kind === "availability" ? "Busy" : p.title ?? "Title not shared"}</b>
            {start && end && <small>{result.allDay ? "All day" : `${time(start)} – ${time(end)}`}</small>}
            {p.status && p.status.toLowerCase() !== "confirmed" && <small className="warn">{p.status}</small>}
          </span>
        </div>
        {(p.location || p.attendees || p.link) && (
          <ul className="xi">
            {(
              [
                ["pin", "Where", p.location],
                ["users", "Guests", p.attendees],
                ["link", "Link", p.link],
              ] as const
            )
              .filter(([, , v]) => v)
              .map(([icon, label, v]) => (
                <li key={label}>
                  <Icon name={icon} />
                  <span className="sr-only">{label}: </span>
                  {v}
                </li>
              ))}
          </ul>
        )}
        {p.description && <p className="xb"><Linked text={p.description} /></p>}
      </div>
    );
  }
  return (
    <div className="xcard">
      {p.location && <small className="xs">{p.location}</small>}
      {p.title && <b className="xt">{p.title}</b>}
      {(p.created || p.date) && <small className="xs">{[p.created && "Created " + p.created, p.date && "Edited " + p.date].filter(Boolean).join(" · ")}</small>}
      {(p.body || p.snippet) && <p className="xb"><Linked text={(p.body ?? p.snippet)!} /></p>}
      {/* Your own document: its link, when shared, as the control that opens it (an example's made-up address draws nothing). */}
      {kind === "document" && docsHref(p.link) && (
        <span className="xo">
          <OpenInDocs url={p.link} title={p.title} />
        </span>
      )}
    </div>
  );
}



/**
 * Why the owner's own results are missing: the server's note when the
 * service changed how it works, which lasts until the change is checked,
 * rather than a passing failure.
 */
const notLoaded = (note: string | undefined) =>
  note && /changed how it works/.test(note) ? note : "Your own results could not be loaded.";

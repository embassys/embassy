// One layout for a permission in every state (docs/design/permission-page/spec.md,
// agreed 2026-10-14): a request waiting for you, a request you sent, a
// permission and one that ended. The request page, the sent request page and
// the permission page keep their own routes and data, and each is built from
// these parts in the same order: the header (who, the sentence, one status
// line, why they asked), what they get, the terms, and the one main action.
// The permission page itself is now one card of rows (Permission.tsx), with
// its recent uses from here. Anything that can be changed has a chevron or a tick; read-only rows
// have neither.
import { useState, type ReactNode } from "react";
import { api, query } from "../api";
import { capital, DAY, day, sameDay, time } from "../format";
import { accountChangeText, denialText, failedUpstream, longWeekday, usedPhrase } from "../plain";
import { Link, paths } from "../router";
import { useLoad, useReady } from "../session";
import { isAccountChange, type AccessEntry } from "../types";
import { Avatar, Loading, Tile } from "../ui/bits";
import { Agent, Icon, type IconName } from "../ui/icons";
import { resourceParts, type Kind } from "./preview";

/** "today", "yesterday", "Monday", "2 Oct": when something happened, inside a sentence. */
export function dayWords(s: string | Date) {
  const d = typeof s === "string" ? new Date(s) : s;
  const now = new Date();
  if (sameDay(d, now)) return "today";
  if (sameDay(d, new Date(now.getTime() - DAY))) return "yesterday";
  if (d.getTime() < now.getTime() && now.getTime() - d.getTime() < 6 * DAY) return longWeekday(d);
  return day(d);
}

/* ------------------------------------------------------------------ header */

export type StatusTone = "wait" | "live" | "ended";

/** The person a permission is with: their island and eyebrow open their page when `to` is set. */
export interface HeaderPerson {
  id: string;
  name: string;
  handle: string;
  to?: string;
  /** The eyebrow link's accessible name. */
  label?: string;
  /**
   * Who asks as the server checked it (D139): the address they sign in with,
   * or `bob@acme` and their server for someone on another one. Drawn whole
   * on its own line, since the name beside it is theirs to choose.
   */
  checked?: { address: string; server: string | null } | null;
}

/**
 * The header in every state: a 52px island (the person's, or your lagoon
 * "You" island for your own permission), the eyebrow with their name and
 * username, the one-sentence title, one status line and, when there is a
 * purpose, their assistant's words with who asked under them.
 */
export function PermHeader({
  person,
  title,
  status,
  note,
  why,
}: {
  /** Null for your own permission: the lagoon island and no eyebrow. */
  person: HeaderPerson | null;
  title: ReactNode;
  status: { tone: StatusTone; text: ReactNode; data?: Record<string, string> };
  /** Directly under the status line, such as the paused note. */
  note?: ReactNode;
  why?: { text: string; color: string; who: string } | null;
}) {
  const { me } = useReady();
  const island = person ? <Avatar id={person.id} name={person.name} size="xl" /> : <Avatar id={me.id} name="You" size="xl" me />;
  return (
    <header className="pp-head">
      <div className="pp-who">
        {person?.to ? (
          // The eyebrow is the link people read; the island is the same link for a pointer.
          <Link className="pp-isle" to={person.to} tabIndex={-1} aria-hidden="true">
            {island}
          </Link>
        ) : (
          <span className="pp-isle">{island}</span>
        )}
        <div className="pp-t">
          {person &&
            (person.to ? (
              <Link className="pp-eyebrow" to={person.to} aria-label={person.label ?? `${person.name}, @${person.handle}`} data-person-link>
                <span className="pp-eb-w">
                  <span className="pp-eb-n">{person.name}</span>
                  <span className="pp-eb-h">· @{person.handle}</span>
                </span>
                <Icon name="chevron" className="pp-eb-c" />
              </Link>
            ) : (
              <span className="pp-eyebrow" data-person>
                <span className="pp-eb-w">
                  <span className="pp-eb-n">{person.name}</span>
                  <span className="pp-eb-h">· @{person.handle}</span>
                </span>
              </span>
            ))}
          {person?.checked && (
            <p className="pp-checked" data-asker={person.checked.address}>
              <span>{person.checked.address}</span>
              {person.checked.server && <span className="tag">From another server</span>}
            </p>
          )}
          <h1 className="pp-title">{title}</h1>
          <p className="pp-status" data-tone={status.tone} {...status.data}>
            {status.tone === "wait" ? <Icon name="clock" /> : <i className="pp-dot" aria-hidden="true" />}
            <span>{status.text}</span>
          </p>
          {note}
        </div>
      </div>
      {why && (
        <div className="pp-why">
          <Agent color={why.color} />
          <p>
            <span className="pp-why-q">“{why.text}”</span>
            <small>{why.who}</small>
          </p>
        </div>
      )}
    </header>
  );
}

/* ------------------------------------------------------- what they get */

/** A section: its heading on the left, an optional hint or link on the right. */
export function PermSection({ id, title, hint, action, children, className = "", data }: {
  id: string;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  data?: Record<string, string>;
}) {
  return (
    <section className={"pp-sec " + className} aria-labelledby={id} {...data}>
      <div className="pp-sh">
        <h2 id={id}>{title}</h2>
        {hint && <span className="pp-hint">{hint}</span>}
        {action}
      </div>
      {children}
    </section>
  );
}

/** The resource card: the sand kind tile and the resource's name, its filter chips, then its parts. */
export function ResourceCard({ icon, name, tag, chips, children, data }: {
  icon: IconName;
  name: string;
  /** Beside the name, such as Example while the values are made up. */
  tag?: ReactNode;
  chips?: ReactNode;
  children?: ReactNode;
  data?: Record<string, string>;
}) {
  return (
    <div className="pp-card pp-res" {...data}>
      <div className="pp-res-h">
        <Tile icon={icon} className="pp-kind" />
        <b>{name}</b>
        {tag}
      </div>
      {chips && (
        <div className="pp-chips" data-limits>
          {chips}
        </div>
      )}
      {children}
    </div>
  );
}

/** One filter chip: a muted label and the value in ink, or a calendar icon and a range. */
export function Chip({ label, value, icon }: { label?: string; value: ReactNode; icon?: IconName }) {
  return (
    <span className="pp-chip" data-limit-chip>
      {icon && <Icon name={icon} />}
      {label && <i>{label} </i>}
      <b>{value}</b>
    </span>
  );
}

const CHIP_LABEL = /^(From|To|Cc|With|Subject contains|Title contains|Titled|Subject|Mentions|Matching|At|On)\s+(.+)$/;

/** A limit in plain words as a chip: "From billing@example.test" reads From, then the address. */
export function LimitChip({ icon, text }: { icon: string; text: string }) {
  if (icon === "calendar" || icon === "clock") return <Chip icon="calendar" value={text} />;
  const m = text.match(CHIP_LABEL);
  return m ? <Chip label={m[1]} value={m[2]} /> : <Chip value={text} />;
}

/**
 * The shared parts in every state but a request waiting for you: one
 * wrapping flow of a small lagoon check and the part's name each, in one
 * block without dividers.
 */
export function PartsFlow({ items, onEdit, editLabel }: { items: { label: string; key?: string }[]; onEdit?: () => void; editLabel?: string }) {
  if (!items.length) return null;
  const flow = (
    <ul className="pp-flow" data-parts>
      {items.map((x) => (
        <li key={x.key ?? x.label} data-part={x.key ?? x.label}>
          <Icon name="check" className="pp-chk" />
          <span>{x.label}</span>
        </li>
      ))}
    </ul>
  );
  if (!onEdit) return flow;
  // The owner can leave parts out: the whole block opens the editor, and says so with a chevron.
  return (
    <button type="button" className="pp-flow-tap" aria-haspopup="dialog" aria-label={editLabel} onClick={onEdit} data-permission-parts>
      {flow}
      <Icon name="chevron" className="pp-chev" />
    </button>
  );
}

/** Everything left out, in one muted line ("Not shared: To, Cc and attachments"). */
export function NotLine({ word, items }: { word: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <p className="pp-not" data-not-shared>
      {word}: {listWords(items)}
    </p>
  );
}

/** "To, Cc and attachments", "titles, places, guests and notes". */
export function listWords(items: string[]) {
  // Field names that are names (To, Cc) keep their capital; the rest read as words.
  const words = items.map((x) => (/^(To|Cc)$/.test(x) ? x : x.toLowerCase()));
  return words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " and " + words[words.length - 1];
}

/**
 * The parts a read shares and leaves out, from the template's fields, for the
 * read-only states. Busy times are one part; an action is one line of its own.
 */
export function readParts(kind: Kind, fields: string[], busyWho: string): { rows: string[]; left: string[] } {
  if (kind === "availability") return { rows: [`When ${busyWho} busy`], left: ["titles", "places", "guests", "notes"] };
  const parts = resourceParts(kind, fields);
  return { rows: parts.filter((p) => p.fields.length).map((p) => p.label), left: parts.filter((p) => !p.fields.length).map((p) => p.label) };
}

/* ------------------------------------------------------------------- terms */

/** The terms card: label/value rows, the label muted on the left and the value in ink on the right. */
export function Terms({ children }: { children: ReactNode }) {
  return (
    <div className="pp-card pp-terms" data-terms>
      {children}
    </div>
  );
}

/**
 * One term. Read-only without `onToggle` or `onOpen`; with `onToggle` the row
 * opens the existing control under it, with `onOpen` a dialog, and either way
 * it carries a chevron.
 */
export function TermRow({
  label,
  value,
  icon,
  tone,
  open = false,
  onToggle,
  onOpen,
  children,
  data,
}: {
  label: string;
  value: ReactNode;
  icon?: IconName;
  tone?: "soon" | "quiet";
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  children?: ReactNode;
  data?: Record<string, string>;
}) {
  const id = "pp-term-" + label.toLowerCase().replace(/[^a-z]+/g, "-");
  const inner = (
    <>
      <span className="pp-k">{label}</span>
      <span className={"pp-v" + (tone ? " " + tone : "")}>
        {icon && <Icon name={icon} className="pp-v-ic" />}
        <span className="pp-v-t">{value}</span>
        {(onToggle || onOpen) && <Icon name="chevron" className="pp-chev" />}
      </span>
    </>
  );
  return (
    <div className={"pp-term" + (open ? " open" : "")} {...data}>
      {onOpen ? (
        <button type="button" className="pp-row pp-tap" aria-haspopup="dialog" onClick={onOpen}>
          {inner}
        </button>
      ) : onToggle ? (
        <button type="button" className="pp-row pp-tap" aria-expanded={open} aria-controls={id} onClick={onToggle}>
          {inner}
        </button>
      ) : (
        <div className="pp-row">{inner}</div>
      )}
      {onToggle && open && (
        <div className="pp-open" id={id}>
          {children}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- main action */

/** End access, Stop using this or Withdraw: a full-width capsule in the flag colour, and what it does. */
export function MainAction({ label, line, onClick, data }: { label: string; line: string; onClick: () => void; data?: Record<string, string> }) {
  return (
    <section className="pp-main" {...data}>
      <button type="button" className="pp-end" onClick={onClick}>
        {label}
      </button>
      <p>{line}</p>
    </section>
  );
}

/* ------------------------------------------------------------ recent use */

/** "Today", "Yesterday", "Monday", "3 Oct": the day of a use, in the left column. */
function useDay(d: Date) {
  const now = new Date();
  if (sameDay(d, now)) return "Today";
  if (sameDay(d, new Date(now.getTime() - DAY))) return "Yesterday";
  if (now.getTime() - d.getTime() < 6 * DAY) return longWeekday(d);
  return day(d);
}

/**
 * A permission's last few uses as rows, each opening its own page, newest
 * first; on the holder's side each names the agent that made it.
 */
export function RecentUses({
  role,
  grant,
  template,
  icon,
  nameOf,
  count = 3,
}: {
  role: "owner" | "requester";
  grant: string;
  template: string;
  icon: string;
  nameOf?: (e: AccessEntry) => string;
  count?: number;
}) {
  const log = useLoad(() => api<AccessEntry[]>("/v1/access-log" + query({ role, grant_id: grant, limit: count })), [role, grant, count]);
  const entries = log.data;
  if (!entries) return log.error ? <p className="pp-none">{log.error}</p> : <Loading />;
  if (!entries.length) return <p className="pp-none">Not used yet.</p>;
  return (
    <div className="slist hcard pp-recent" data-recent-uses>
      {entries.slice(0, count).map((e, i) => {
        const d = new Date(e.occurred_at);
        const change = isAccountChange(e);
        const stopped = !change && e.outcome !== "ok";
        const who = role === "requester" && nameOf ? nameOf(e) : "";
        const text = change ? accountChangeText(e, role) : stopped ? (failedUpstream(e) ? "Did not go through" : "Stopped") : capital(usedPhrase(e, template, role));
        const sub = stopped ? denialText(e) : who;
        const at = useDay(d) + (sameDay(d, new Date()) ? " " + time(d) : "");
        const row = (
          <>
            <span className={"lead soft" + (stopped ? " amb" : "")} aria-hidden="true">
              <Icon name={icon} />
            </span>
            <span className="t">
              <span className="t1">{text}</span>
              {sub && <span className="t2">{sub}</span>}
            </span>
            <span className="hdue">{at}</span>
          </>
        );
        return change ? (
          <div className="hrow" key={e.trace_id + i} data-outcome={e.action}>
            {row}
          </div>
        ) : (
          <Link className="hrow" key={e.trace_id + i} to={paths.entry(role, e)} data-outcome={stopped ? "stopped" : "ok"}>
            {row}
          </Link>
        );
      })}
    </div>
  );
}

/** Whether a disclosure row is open, one at a time is not enforced: each row keeps its own. */
export function useOpen(initial: Record<string, boolean> = {}) {
  const [open, setOpen] = useState(initial);
  return { is: (k: string) => !!open[k], toggle: (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] })), set: (k: string, v: boolean) => setOpen((o) => ({ ...o, [k]: v })) };
}

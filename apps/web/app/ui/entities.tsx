// One look for each kind of thing, so a row explains itself before it is
// read (the islands refresh, 2026-10-09): your accounts are white tiles with
// the service's mark and a small plug, addresses and domains are plain text
// after an @ or a globe, never an avatar, and a week of use is seven small
// bars. People stay islands (Avatar) and assistants stay faces (Agent).
import { useState } from "react";
import { connectorOf } from "../catalog";
import { kindIcon, num, plural } from "../format";
import { Icon } from "./icons";

/**
 * The service's mark for an account: the catalog's letter and colour for its
 * connector (`brand`), else a letter in a colour set by class for the
 * providers drawn before the catalog, else the name's first letter.
 */
function markOf(slug: string, name: string): { letter: string; tone: string; color?: string } {
  const brand = connectorOf(slug)?.brand;
  if (brand) return { letter: brand.mark, tone: "p-brand", color: brand.color };
  const s = slug.toLowerCase();
  if (s.startsWith("google") || s.includes("gmail")) return { letter: "G", tone: "p-google" };
  if (s.startsWith("microsoft") || s.includes("outlook")) return { letter: "O", tone: "p-microsoft" };
  if (s.includes("icloud") || s.startsWith("apple")) return { letter: "i", tone: "p-apple" };
  if (s.includes("notion")) return { letter: "N", tone: "p-notion" };
  return { letter: (name.trim()[0] || "?").toUpperCase(), tone: "p-other" };
}

/** The device icon for a connector on the owner's own device: its kind's. */
const deviceIcon = (slug: string) => (connectorOf(slug)?.connect === "device" ? kindIcon(slug) : "");

/**
 * One of your accounts: a white tile with the service's mark and a plug,
 * which turns amber when the account needs signing in again.
 */
export function AccountTile({ slug, name, warn = false, size = "" }: { slug: string; name: string; warn?: boolean; size?: "" | "lg" | "xl" }) {
  // A device is named by its owner, so its first letter means nothing: a
  // location device shows a pin, a device calendar a calendar.
  const device = deviceIcon(slug) || (slug === "envoy_location" ? "pin" : slug === "envoy_calendar" ? "calendar" : "");
  const { letter, tone, color } = device ? { letter: "", tone: "p-device", color: undefined } : markOf(slug, name);
  return (
    <span className={"acct-tile " + tone + (size ? " " + size : "") + (warn ? " warn" : "")} aria-hidden="true">
      {/* The brand's colour, set on the element rather than in a style attribute the CSP refuses. */}
      <span className="acct-l" ref={(e) => { if (color) e?.style.setProperty("color", color); else e?.style.removeProperty("color"); }}>
        {device ? <Icon name={device} /> : letter}
      </span>
    </span>
  );
}

export interface AccountRef {
  id: string;
  label: string;
  slug: string;
  name: string;
  warn?: boolean;
}

/** The accounts a permission reads: one by its address, several as a stack and a count. */
export function AccountsLine({ accounts }: { accounts: AccountRef[] }) {
  if (!accounts.length) return null;
  const all = accounts.map((a) => a.label).filter(Boolean).join(", ");
  const a = accounts.length === 1 ? accounts[0] : undefined;
  if (a) {
    return (
      <span className="atok" data-accounts title={all}>
        <AccountTile slug={a.slug} name={a.name} warn={a.warn} />
        <span className="aname">{a.label}</span>
      </span>
    );
  }
  return (
    <span className="atok" data-accounts title={all}>
      <span className="astack">
        {accounts.slice(0, 3).map((a) => (
          <AccountTile key={a.id} slug={a.slug} name={a.name} warn={a.warn} />
        ))}
      </span>
      <span className="aname">{plural(accounts.length, "account")}</span>
    </span>
  );
}

/** Every account as a chip, the first few and then "+N more". */
export function AccountChips({ accounts, first = 3 }: { accounts: AccountRef[]; first?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? accounts : accounts.slice(0, first);
  const hidden = accounts.length - shown.length;
  return (
    <span className="achips" data-accounts>
      {shown.map((a) => (
        <span className="achip" key={a.id} title={a.name}>
          <AccountTile slug={a.slug} name={a.name} warn={a.warn} />
          <span className="aname">{a.label}</span>
        </span>
      ))}
      {hidden > 0 && (
        <button type="button" className="achip more" onClick={() => setAll(true)}>
          +{num(hidden)} more
        </button>
      )}
    </span>
  );
}

/** An address or a domain a permission is limited to: @ for one address, a globe for a domain. */
export function AddressGlyph({ value }: { value: string }) {
  return <Icon name={value.includes("@") ? "at" : "globe"} className="glyph" />;
}

const height = (h: number) => (el: HTMLElement | null) => {
  // Through the CSSOM: the app's CSP allows no style attributes.
  if (el) el.style.height = Math.round(h * 100) + "%";
};

/**
 * A week of use as seven small bars, Monday to Sunday: lagoon where something
 * was used, a faint stub where nothing was, fainter still for days to come.
 */
export function MiniWeek({ days, today }: { days: number[]; today: number }) {
  const max = Math.max(1, ...days);
  return (
    <span className="spark" aria-hidden="true">
      {days.map((n, i) => (
        <i key={i} className={n ? "on" : i > today ? "off fut" : "off"} ref={n ? height(Math.max(0.45, n / max)) : undefined} />
      ))}
    </span>
  );
}

/** One drawn bar, lagoon when it crosses and faint when it stays. */
const R = ({ x, y, w, on, h = 2.5 }: { x: number; y: number; w: number; on: boolean; h?: number }) => (
  <rect x={x} y={y} width={w} height={h} rx={h / 2} className={on ? "on" : "off"} />
);

/**
 * What a permission shares, drawn small (approved 2026-10-10): a frame with
 * an email's three lines (sender, subject, message; the shared ones in
 * lagoon), an event as one lagoon block, busy times as one grey block, a
 * document as its title and lines. The words ("Sender, date and subject")
 * are its label and tooltip. Several permissions behind one row show a
 * second frame behind it.
 */
export function SharedThumb({ kind, on, label, stack = 1 }: { kind: string; on: string[]; label: string; stack?: number }) {
  const has = (p: string) => on.includes(p) || on.includes("all");
  let inner;
  if (kind === "email")
    inner = (
      <>
        <R x={5} y={5} w={9} on={has("head")} />
        <R x={5} y={9} w={14} on={has("subject")} />
        <R x={5} y={13} w={11} on={has("body")} />
      </>
    );
  else if (kind === "availability") inner = <rect x={5} y={6} width={14} height={8} rx={2.5} className="busy" />;
  else if (kind === "event") inner = <rect x={5} y={5} width={14} height={10} rx={2.5} className="on" />;
  // Where the owner is: one map pin.
  else if (kind === "location") inner = <path className="on" d="M12 3.5a4.5 4.5 0 0 0-4.5 4.5c0 3.4 4.5 8.5 4.5 8.5s4.5-5.1 4.5-8.5A4.5 4.5 0 0 0 12 3.5zm0 3a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z" fillRule="evenodd" />;
  else if (kind === "document")
    inner = (
      <>
        <R x={5} y={4.5} w={8} on={has("title")} />
        <R x={5} y={9} w={14} h={2} on={has("body")} />
        <R x={5} y={12.5} w={12} h={2} on={has("body")} />
      </>
    );
  else
    inner = (
      <>
        <R x={5} y={5} w={11} on={has("all")} />
        <R x={5} y={9} w={14} on={has("all")} />
        <R x={5} y={13} w={9} on={has("all")} />
      </>
    );
  const svg = (
    <svg className="pt" width="24" height="20" viewBox="0 0 24 20" role="img" aria-label={label}>
      <title>{label}</title>
      <rect className="frame" x="0.5" y="0.5" width="23" height="19" rx="5" />
      {inner}
    </svg>
  );
  if (stack < 2) return <span className="ptw">{svg}</span>;
  return (
    <span className="ptw ptstack" title={`${label} · ${num(stack)} permissions`}>
      <span className="ptback" aria-hidden="true" />
      {svg}
    </span>
  );
}

/**
 * What a request would share, drawn larger beside its name on the request
 * page: events and busy times as a calendar page (CalendarThumb), a
 * document as a page with a folded corner, an email as its three lines (the
 * shared ones in lagoon).
 */
export function RequestThumb({ kind, on, label }: { kind: string; on: string[]; label: string }) {
  const has = (p: string) => on.includes(p) || on.includes("all");
  const fill = (shared: boolean) => (shared ? "rt-on" : "rt-off");
  if (kind === "document")
    return (
      <svg className="rthumb" width="40" height="48" viewBox="0 0 40 48" role="img" aria-label={label}>
        <path className="rt-frame" d="M3 .5h24l12.5 12.5V45a2.5 2.5 0 0 1-2.5 2.5H3A2.5 2.5 0 0 1 .5 45V3A2.5 2.5 0 0 1 3 .5z" />
        <rect className={fill(has("title"))} x="7" y="11" width="14" height="3.5" rx="1.75" />
        <rect className={fill(has("body"))} x="7" y="20" width="26" height="3" rx="1.5" />
        <rect className={fill(has("body"))} x="7" y="27" width="22" height="3" rx="1.5" />
        <rect className={fill(has("body"))} x="7" y="34" width="24" height="3" rx="1.5" />
      </svg>
    );
  if (kind === "busy" || kind === "availability" || kind === "event" || kind === "create") return <CalendarThumb kind={kind} label={label} />;
  // The owner's position: a map tile with two faint streets and a lagoon pin.
  if (kind === "location")
    return (
      <svg className="rthumb" width="48" height="40" viewBox="0 0 48 40" role="img" aria-label={label}>
        <rect className="rt-frame" x=".5" y=".5" width="47" height="39" rx="9" />
        <rect className="rt-off" x="4" y="25" width="40" height="3" rx="1.5" />
        <rect className="rt-off" x="30" y="4" width="3" height="32" rx="1.5" />
        <path className="rt-on" d="M20 7a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 4.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" fillRule="evenodd" />
      </svg>
    );
  return (
    <svg className="rthumb" width="48" height="40" viewBox="0 0 48 40" role="img" aria-label={label}>
      <rect className="rt-frame" x=".5" y=".5" width="47" height="39" rx="9" />
      <rect className={fill(has("head"))} x="9" y="10" width="16" height="3.5" rx="1.75" />
      <rect className={fill(has("subject"))} x="9" y="18" width="28" height="3.5" rx="1.75" />
      <rect className={fill(has("body"))} x="9" y="26" width="22" height="3.5" rx="1.75" />
    </svg>
  );
}

/**
 * A calendar page for the request's events: a sand header with two binder
 * rings, three hour lines, then the events. Read events are a lagoon block
 * with a title line and a second, paler event; adding one is a single block
 * with a "+"; busy times are grey blocks with nothing readable. Until
 * 2026-10-10 this was one lagoon block in a frame, which read as a blob.
 */
function CalendarThumb({ kind, label }: { kind: string; label: string }) {
  const hours = [16.5, 24, 31.5];
  let events;
  if (kind === "busy" || kind === "availability")
    events = (
      <>
        <rect className="cal-busy" x="11" y="17.5" width="22" height="6" rx="3" />
        <rect className="cal-busy" x="19" y="32.5" width="20" height="5.5" rx="2.75" />
      </>
    );
  else if (kind === "create")
    events = (
      <>
        <rect className="rt-on" x="12" y="17.5" width="22" height="13.5" rx="3" />
        <rect className="cal-title" x="15" y="20.5" width="12" height="2" rx="1" />
        <circle className="cal-plus" cx="34" cy="17.5" r="5" />
        <path className="cal-plus-sign" d="M34 14.5v6M31 17.5h6" />
      </>
    );
  else
    events = (
      <>
        <rect className="rt-on" x="11" y="17.5" width="20" height="13.5" rx="3" />
        <rect className="cal-title" x="14" y="20.5" width="11" height="2" rx="1" />
        <rect className="cal-soft" x="33" y="25" width="10.5" height="10.5" rx="2.5" />
        <rect className="rt-on" x="33" y="25" width="1.5" height="10.5" rx=".75" />
      </>
    );
  return (
    <svg className="rthumb cal" width="48" height="40" viewBox="0 0 48 40" overflow="visible" role="img" aria-label={label}>
      <rect className="cal-frame" x=".25" y=".25" width="47.5" height="39.5" rx="8" />
      <path className="cal-band" d="M8.25 .5h31.5a7.75 7.75 0 0 1 7.75 7.75V9H.5v-.75A7.75 7.75 0 0 1 8.25 .5z" />
      <circle className="cal-ring" cx="14" cy="1" r="1.25" />
      <circle className="cal-ring" cx="34" cy="1" r="1.25" />
      {hours.map((y) => (
        <g key={y}>
          <rect className="cal-tick" x="5" y={y - 0.5} width="2" height="1" />
          <path className="cal-hour" d={`M8.5 ${y}H43.5`} />
        </g>
      ))}
      {events}
    </svg>
  );
}

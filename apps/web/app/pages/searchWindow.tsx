// A connector's time limit (D249): the time every search of it keeps to,
// whoever asks. Set when the connector is first connected, changed on the
// connector's page, and named wherever the connector is listed. A request
// that names dates outside it waits for the owner, who sees why. The Apple
// and Android apps have the same choices, in the same words.
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import { capability, day } from "../format";
import { useSession } from "../session";
import type { Connection, SearchWindow, SearchWindowField } from "../types";
import { Dialog, FormError, useSubmit, useToast } from "../ui/bits";

/** What the limit keeps to, as a sentence starts: "Emails received", "Events". */
export const FIELD_WORDS: Record<SearchWindowField, string> = {
  received: "Emails received",
  start: "Events",
  modified: "Documents changed",
  created: "Tasks added",
};

const UNITS: Record<string, [string, string]> = { D: ["day", "days"], W: ["week", "weeks"], M: ["month", "months"], Y: ["year", "years"] };
const PERIOD = /^(-?)P(\d{1,4})([DWMY])$/;

/**
 * A period in words: "6 months", "1 year"; `span`, after Last or Next, drops
 * a single week, month or year's number ("week", "6 months"). Null for a
 * day or nothing.
 */
function periodWords(end: string | null): { n: number; unit: string; span: string; past: boolean } | null {
  const m = end ? PERIOD.exec(end) : null;
  if (!m) return null;
  const n = Number(m[2]);
  const [one, many] = UNITS[m[3]!]!;
  const unit = `${n} ${n === 1 ? one : many}`;
  return { n, unit, span: n === 1 && m[3] !== "D" ? one : unit, past: m[1] === "-" };
}

/** A day of the window as the reader writes it: "20 May", "20 May 2025". */
const dayOf = (d: string) => day(new Date(`${d}T12:00:00Z`));

/** The limit in a few words: "Any time", "Last 6 months", "Since 20 May", "1 month ago to 3 months ahead". */
export function windowWords(w: SearchWindow | null | undefined): string {
  if (!w || (w.from === null && w.to === null)) return "Any time";
  const from = periodWords(w.from);
  const to = periodWords(w.to);
  const today = (p: { n: number } | null) => p !== null && p.n === 0;
  // The most common: the last few months, up to now.
  if (from?.past && from.n > 0 && (w.to === null || today(to))) return `Last ${from.span}`;
  if (today(from) && to && !to.past && to.n > 0) return `Next ${to.span}`;
  const end = (value: string | null, date: string | null, p: ReturnType<typeof periodWords>) =>
    p ? (p.n === 0 ? "today" : `${p.unit} ${p.past ? "ago" : "ahead"}`) : value && date ? dayOf(date) : "";
  const start = end(w.from, w.from_date, from);
  const finish = end(w.to, w.to_date, to);
  if (w.to === null) return `Since ${start}`;
  if (w.from === null) return `Until ${finish}`;
  return `${start.replace(/^./, (c) => c.toUpperCase())} to ${finish}`;
}

/** The limit as a connector's line says it: "Emails received in the last 6 months". */
export function windowLine(w: SearchWindow): string {
  const words = windowWords(w);
  if (words === "Any time") return `${FIELD_WORDS[w.field]} at any time`;
  const lower = words.replace(/^./, (c) => c.toLowerCase());
  return `${FIELD_WORDS[w.field]} ${/^(last|next) /.test(lower) ? "in the " + lower : lower}`;
}

/**
 * The days a request names itself, where its own words do not show them
 * (D249): "changed up to 12 Nov" for documents, "added from 1 Nov" for
 * tasks, "changed 1 Nov – 12 Nov"; empty for email and events, whose search
 * and range already say them, or when it names none.
 */
export function askedDatesWords(d: { from: string | null; to: string | null; field: SearchWindowField } | null | undefined): string {
  if (!d || (d.field !== "modified" && d.field !== "created")) return "";
  const verb = d.field === "modified" ? "changed" : "added";
  if (d.from && d.to) return `${verb} ${dayOf(d.from)} – ${dayOf(d.to)}`;
  if (d.from) return `${verb} from ${dayOf(d.from)}`;
  return d.to ? `${verb} up to ${dayOf(d.to)}` : "";
}

/** Whether a connector's searches can keep to a limit, and it has one. */
export const limited = (c: Connection) => !!c.search_window && (c.search_window.from !== null || c.search_window.to !== null);

/** The choices for each end: a period from today, a day, or open. */
type Choice = { value: string; label: string };
const PAST: Choice[] = [
  { value: "-P1W", label: "1 week ago" },
  { value: "-P1M", label: "1 month ago" },
  { value: "-P3M", label: "3 months ago" },
  { value: "-P6M", label: "6 months ago" },
  { value: "-P1Y", label: "1 year ago" },
  { value: "-P2Y", label: "2 years ago" },
];
const AHEAD: Choice[] = [
  { value: "P1W", label: "1 week ahead" },
  { value: "P1M", label: "1 month ahead" },
  { value: "P3M", label: "3 months ahead" },
  { value: "P6M", label: "6 months ahead" },
  { value: "P1Y", label: "1 year ahead" },
];
const DATE = "date";

/** What each end offers: events also look ahead; everything else stops at today. */
function choices(field: SearchWindowField, end: "from" | "to"): Choice[] {
  if (end === "from") return [{ value: "", label: "Any time" }, ...PAST, ...(field === "start" ? [{ value: "P0D", label: "Today" }] : []), { value: DATE, label: "A date…" }];
  return [{ value: "", label: field === "start" ? "No end" : "Now" }, ...(field === "start" ? [{ value: "P0D", label: "Today" }, ...AHEAD] : []), { value: DATE, label: "A date…" }];
}

/** An end as the form holds it: a choice, and the day when it is a date. */
function formOf(value: string | null, field: SearchWindowField, end: "from" | "to"): { pick: string; date: string } {
  if (value === null) return { pick: "", date: "" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { pick: DATE, date: value };
  return choices(field, end).some((c) => c.value === value) ? { pick: value, date: "" } : { pick: DATE, date: "" };
}

/**
 * Sets a connector's limit: where each search starts and ends. With `first`
 * it is the step after connecting, and Any time leaves it without one.
 */
export function SearchWindowDialog({ connection: c, open, onClose, first = false }: { connection: Connection; open: boolean; onClose: () => void; first?: boolean }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const w = c.search_window;
  const field = w?.field ?? "received";
  const [from, setFrom] = useState(() => formOf(w?.from ?? null, field, "from"));
  const [to, setTo] = useState(() => formOf(w?.to ?? null, field, "to"));
  useEffect(() => {
    if (!open) return;
    setFrom(formOf(w?.from ?? null, field, "from"));
    setTo(formOf(w?.to ?? null, field, "to"));
    // Each time it opens, from what is saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (!w) return null;
  const valueOf = (e: { pick: string; date: string }) => (e.pick === DATE ? e.date || null : e.pick || null);
  const save = (body: { from: string | null; to: string | null }) =>
    void submit.run(async () => {
      await api<Connection>("/v1/connections/" + encodeURIComponent(c.id), "PATCH", { search_window: body });
      toast(body.from === null && body.to === null ? "Agents can search any time." : "Time limit saved.");
      changed();
      onClose();
    });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    save({ from: valueOf(from), to: valueOf(to) });
  };
  const kind = capability(c.connector_slug).toLowerCase();
  const what = FIELD_WORDS[field].toLowerCase();
  const end = (label: string, key: "from" | "to", state: { pick: string; date: string }, set: (v: { pick: string; date: string }) => void) => (
    <div className="fld-row">
      <label className="fld">
        <span>{label}</span>
        <select value={state.pick} onChange={(e) => set({ pick: e.target.value, date: state.date })} data-window-end={key}>
          {choices(field, key).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {state.pick === DATE && (
        <label className="fld">
          <span>Date</span>
          <input type="date" value={state.date} required onChange={(e) => set({ pick: DATE, date: e.target.value })} data-window-date={key} />
        </label>
      )}
    </div>
  );
  return (
    <Dialog title={first ? `How far can agents search your ${kind}?` : "Time limit"} open={open} onClose={onClose}>
      <form className="form" onSubmit={onSubmit} data-search-window={c.id}>
        <p className="note">
          Agents, yours included, only see {what} in this time on {c.external_account_label}. An agent that asks for other dates waits for you to approve it first. You can change this on the connector’s page.
        </p>
        {end("From", "from", from, setFrom)}
        {end("To", "to", to, setTo)}
        <FormError error={submit.error} />
        <div className="acts-row">
          {first && (
            <button type="button" className="b sm quiet" onClick={() => save({ from: null, to: null })} disabled={submit.busy} data-window-any>
              Any time
            </button>
          )}
          <span className="sp" />
          {!first && (
            <button type="button" className="b sm quiet" onClick={onClose}>
              Cancel
            </button>
          )}
          <button type="submit" className="b sm primary" disabled={submit.busy} data-window-save>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** How long after connecting a connector still counts as new, for the first step. */
const NEW_MS = 15 * 60 * 1000;

/**
 * After connecting a connector for the first time: its time limit is the
 * first step, then `then` (adding it to your permissions). A connector
 * connected again keeps its limit and skips this.
 */
export function SearchWindowPrompt({ connection, then }: { connection: Connection; then: React.ReactNode }) {
  const fresh = !!connection.search_window && !limited(connection) && Date.now() - new Date(connection.created_at).getTime() < NEW_MS;
  const [open, setOpen] = useState(fresh);
  const [done, setDone] = useState(!fresh);
  if (done) return <>{then}</>;
  return (
    <SearchWindowDialog
      connection={connection}
      open={open}
      first
      onClose={() => {
        setOpen(false);
        setDone(true);
      }}
    />
  );
}

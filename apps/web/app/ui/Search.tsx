// An email search in plain words, everywhere it appears: the summary that
// finishes a title ("Emails sent to hello@embassys.ai"), the limit chips of its
// top-level rows, and the Which emails card, which draws the search as chips:
// one per field, its label and value styled apart, "or" between
// alternatives, and each group as a pill that opens into a box of its own. The rows come from the service
// (`search` on a request or permission, built by `lucene.describe`); labels
// are shown exactly as sent. `params.query` stays the exact search approved,
// one tap away under "See the exact search".
import { Fragment, useState } from "react";
import { sameDay, templateSlug } from "../format";
import type { SearchDates, SearchRow, SearchValue, SearchWords } from "../types";
import { Icon } from "./icons";

/** A request or permission for an email search (`email.query`), whose `params.query` is Lucene. */
export const isEmailSearch = (ref: string) => templateSlug(ref) === "email.query";

/** The search's summary ("sent to hello@embassys.ai") for an email search that has one, else null. */
export function searchSummary(ref: string, search: SearchWords | null | undefined) {
  if (!isEmailSearch(ref) || !search?.summary) return null;
  // Days alone are written as this browser writes dates, like every other date in the app.
  const days = search.rows.length === 1 ? search.rows[0]!.dates : undefined;
  return days ? "received " + datesText(days).replace(/^(Since|Until)/, (w) => w.toLowerCase()) : search.summary;
}

/** The query an email search shows: its words, or the raw query as the fallback. */
export function searchQuery(ref: string, params: Record<string, unknown> | null | undefined) {
  const q = params?.query;
  return isEmailSearch(ref) && typeof q === "string" ? q : "";
}

/**
 * A calendar day ("2026-10-10") as local midnight. `new Date("2026-10-10")`
 * would be midnight in UTC, which names the day before west of Greenwich.
 */
export function calendarDay(s: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/**
 * Inclusive days in words: "10 Oct – 11 Jan", the year on both ends when
 * either is not this year ("10 Oct 2026 – 11 Jan 2027"), "10 Oct" for one
 * day, "Since 10 Oct" and "Until 11 Jan" for an open end.
 */
export function datesText(d: SearchDates, now = new Date()) {
  const start = calendarDay(d.start);
  const end = calendarDay(d.end);
  const year = [start, end].some((x) => x && x.getFullYear() !== now.getFullYear());
  const f = (x: Date) => x.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
  if (start && end) return sameDay(start, end) ? f(start) : `${f(start)} – ${f(end)}`;
  if (start) return "Since " + f(start);
  if (end) return "Until " + f(end);
  return "";
}

/** An address as it is; words in curly quotes. */
export const valueText = (v: SearchValue) => (v.kind === "text" ? `“${v.text}”` : v.text);

/**
 * One row as one sentence: a field "Sent to hello@embassys.ai", "From
 * billing@acme.com or ops@acme.com"; a group as its collapsed pill reads,
 * "Any of 3: From ana@x.com or sent to ana@x.com, or 1 more".
 */
export function rowWords(row: SearchRow, now = new Date()): string {
  if (row.rows?.length) return `${groupTitle(row)}: ${row.summary ?? row.rows.map((r) => rowWords(r, now)).join(`, ${row.join ?? "and"} `)}`;
  if (row.dates) return `${row.label} ${datesText(row.dates, now)}`;
  return `${row.label} ${(row.values ?? []).map(valueText).join(` ${row.join ?? "or"} `)}`;
}

/** A limit chip, in the shapes `Scope` draws. */
export type SearchChip =
  | { type: "people"; icon: string; key: string; values: string[] }
  | { type: "keyword"; icon: string; key: string; values: string[] }
  | { type: "plain"; icon: string; text: string };

const CHIPS: Record<string, { type: "people" | "keyword"; icon: string; key: string }> = {
  From: { type: "people", icon: "person", key: "from" },
  "Sent to": { type: "people", icon: "to", key: "to" },
  "Copied to": { type: "people", icon: "cc", key: "cc" },
  "Subject has": { type: "keyword", icon: "subject", key: "subjects" },
  Mentions: { type: "keyword", icon: "search", key: "keywords" },
};

/**
 * Chips from a search's top-level rows when they all hold: people for From,
 * Sent to and Copied to, keywords for Subject has and Mentions, and the dates
 * for Received. Negated and group rows have no chip (the Which emails card
 * shows them), and alternatives ("or" between the rows) have none at all:
 * they are not limits that all apply.
 */
export function searchChips(search: SearchWords, now = new Date()): SearchChip[] {
  if (search.join === "or") return [];
  return search.rows.flatMap((row): SearchChip[] => {
    if (row.label === "Received" && row.dates) return [{ type: "plain", icon: "calendar", text: datesText(row.dates, now) }];
    const chip = CHIPS[row.label ?? ""];
    const values = (row.values ?? []).map((v) => v.text).filter(Boolean);
    return chip && values.length && !row.rows?.length ? [{ ...chip, values }] : [];
  });
}

/**
 * The first value under one of `labels`, nested rows included: the sender or
 * topic made-up example emails take. A negated field has its own label ("Not
 * from"), so it never matches.
 */
export function firstValue(rows: SearchRow[] | null | undefined, labels: string[]): string | undefined {
  for (const row of rows ?? []) {
    if (row.label && labels.includes(row.label) && row.values?.[0]?.text) return row.values[0].text;
    if (row.rows?.length) {
      const found = firstValue(row.rows, labels);
      if (found) return found;
    }
  }
  return undefined;
}

/** A group's name with its count: "Any of 3". */
export const groupTitle = (row: SearchRow) => `${row.label ?? (row.join === "or" ? "Any of" : "All of")} ${row.rows?.length ?? 0}`;

/**
 * One field as a chip: the calendar for dates, then the label (muted) and the
 * value (ink). An address has no initial: a letter in a circle reads as a
 * person. Several values stay in
 * one chip, joined by the muted join word; a long value wraps, never cut.
 */
function FieldChip({ row }: { row: SearchRow }) {
  const values = row.values ?? [];
  return (
    <span className={"sw-chip" + (row.dates ? "" : " words")} data-chip>
      <span className="sr-only">{rowWords(row)}</span>
      {row.dates && <Icon name="calendar" className="sw-cal" />}
      <span className="k" aria-hidden="true">
        {row.label}
      </span>
      <span className="v" aria-hidden="true">
        {row.dates
          ? datesText(row.dates)
          : values.map((v, i) => (
              <Fragment key={i}>
                {i > 0 && <span className="j"> {row.join ?? "or"} </span>}
                {valueText(v)}
              </Fragment>
            ))}
      </span>
    </span>
  );
}

/**
 * A group: closed, a pill with its name, count and summary; open, a box as
 * wide as the card with its own chips. Closed at first, and kept open or
 * closed while the page is open.
 */
function Group({ row }: { row: SearchRow }) {
  const [open, setOpen] = useState(false);
  const title = groupTitle(row);
  if (!open)
    return (
      <button type="button" className="sw-pill" aria-expanded="false" aria-label={`${title}: ${row.summary ?? ""}`} onClick={() => setOpen(true)} data-group>
        <b>{title}</b>
        <span className="sum">{row.summary}</span>
        <Icon name="chevron" />
      </button>
    );
  return (
    <div className="sw-box" data-group-open>
      <button type="button" className="sw-legend" aria-expanded="true" aria-label={title} onClick={() => setOpen(false)}>
        {row.label}
        <Icon name="chevron" />
      </button>
      <Chips rows={row.rows ?? []} join={row.join ?? "and"} />
    </div>
  );
}

/** Chips flowing left to right and wrapping, with "or" between alternatives. */
function Chips({ rows, join }: { rows: SearchRow[]; join: "and" | "or" }) {
  return (
    <div className="sw-flow">
      {rows.map((row, i) => (
        <Fragment key={i}>
          {join === "or" && i > 0 && (
            <span className="sw-or" data-or>
              or
            </span>
          )}
          {row.rows?.length ? <Group row={row} /> : <FieldChip row={row} />}
        </Fragment>
      ))}
    </div>
  );
}

/**
 * The Which emails card. Without words (an old search the service can no
 * longer read) it shows the query itself on one "Search" row, and nothing
 * is hidden behind the disclosure.
 */
export function WhichEmails({ search, query }: { search?: SearchWords | null; query: string }) {
  const rows = search?.rows?.length ? search.rows : null;
  return (
    <div className="slist which" data-which-emails>
      {rows && rows.length > 1 && <p className="sw-lead">{search?.join === "or" ? "Emails that match any of these:" : "Emails that match all of these:"}</p>}
      <Chips rows={rows ?? [{ label: "Search", values: [{ text: query, kind: "text" }], join: "or" }]} join={search?.join ?? "and"} />
      {rows && query && (
        <details className="sw-raw">
          <summary>
            See the exact search
            <Icon name="chevron" />
          </summary>
          <code data-query>{query}</code>
        </details>
      )}
    </div>
  );
}

/**
 * A list row's title for an email search, the part that differs between
 * rows in bold: "Emails from **hello@embassys.ai**", "Emails sent to
 * **a@x.com** or **b@x.com**", then "and more" when other fields also
 * apply; a search of days alone, "Emails received **26 Oct – 1 Nov**". Null
 * when the search has neither to lead with.
 */
export function SearchTitle({ search, now = new Date() }: { search: SearchWords | null | undefined; now?: Date }) {
  const fields = (search?.rows ?? []).filter((r) => r.values?.length && !r.rows?.length);
  const lead = fields[0];
  const days = search?.rows.length === 1 ? search.rows[0]!.dates : undefined;
  if (search && !lead && days)
    return (
      <span data-search-title>
        Emails received <b>{datesText(days, now)}</b>
      </span>
    );
  if (!search || !lead) return null;
  const others = search.rows.filter((r) => r !== lead && !(r.label === "Received" && r.dates)).length;
  const values = lead.values ?? [];
  return (
    <span data-search-title>
      Emails {lead.label!.charAt(0).toLowerCase() + lead.label!.slice(1)}{" "}
      {values.map((v, i) => (
        <Fragment key={i}>
          {i > 0 && ` ${lead.join ?? "or"} `}
          <b>{valueText(v)}</b>
        </Fragment>
      ))}
      {others > 0 && ` ${search.join} more`}
    </span>
  );
}

/**
 * The days a search covers when every row must hold ("Since 1 Oct"), for a
 * row's second line; none when the days are the whole search, since
 * `SearchTitle` leads with them.
 */
export function searchDays(search: SearchWords | null | undefined, now = new Date()): string {
  if (!search || search.join === "or" || search.rows.length < 2) return "";
  const dates = search.rows.find((r) => r.label === "Received" && r.dates)?.dates;
  return dates ? datesText(dates, now) : "";
}

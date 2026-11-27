/**
 * An email search in plain words (`SearchWords`), for the apps: the rows a
 * "Which emails" card draws instead of the Lucene text, and a one-line
 * summary for lists ("Emails from billing@acme.com"). `params.query` stays
 * the exact search approved; these words only describe it.
 *
 * Rows: "From", "Sent to", "Copied to", "Subject has", "Mentions" (a word
 * anywhere) and "Received" (days); a negated row reads "Not from", "Not sent
 * to", "Not copied to", "Subject has no", "Doesn't mention" or "Not
 * received". Alternatives of one field fold into one row ("From a or b");
 * other mixes become a group, "Any of" or "All of" ("None of" when negated),
 * with its own summary.
 */
import type { SearchDates, SearchRow, SearchValue, SearchWords } from '@embassys/contracts';
import { parseSearch, type SearchNode } from '@embassys/connector-sdk';

type Join = 'and' | 'or';
type Term = Extract<SearchNode, { type: 'term' }>;
type Range = Extract<SearchNode, { type: 'range' }>;

const LABELS: Record<string, [string, string]> = {
  from: ['From', 'Not from'],
  to: ['Sent to', 'Not sent to'],
  cc: ['Copied to', 'Not copied to'],
  subject: ['Subject has', 'Subject has no'],
  any: ['Mentions', "Doesn't mention"],
};

/** The search in words, or null when it does not parse (the apps then show it as written). */
export function searchWords(query: unknown, now = new Date()): SearchWords | null {
  if (typeof query !== 'string' || !query.trim()) return null;
  let node: SearchNode;
  try {
    node = parseSearch(query);
  } catch {
    return null;
  }
  const join: Join = node.type === 'or' ? 'or' : 'and';
  const rows =
    node.type === 'and' || node.type === 'or' ? rowsOf(node.children, join) : rowsOf([node], 'and');
  return { join, rows, summary: topSummary(rows, join, now) };
}

function rowsOf(nodes: SearchNode[], join: Join): SearchRow[] {
  const rows: SearchRow[] = [];
  for (const node of nodes) {
    const row = rowOf(node);
    // Same field, same sense: one row with both values ("From a or b").
    const same = row.values && rows.find((r) => r.values && r.label === row.label);
    if (same && row.values) {
      same.values = [...same.values!, ...row.values];
      same.join = join;
    } else rows.push(row);
  }
  return rows;
}

function rowOf(node: SearchNode, negated = false): SearchRow {
  switch (node.type) {
    case 'term':
      return termRow(node, negated);
    case 'range':
      return { label: negated ? 'Not received' : 'Received', dates: datesOf(node) };
    case 'not':
      return rowOf(node.child, !negated);
    case 'and':
    case 'or': {
      const join: Join = node.type;
      const rows = rowsOf(node.children, join);
      // One field left after folding: no group around it.
      if (rows.length === 1 && !negated) return rows[0]!;
      const label = negated ? 'None of' : join === 'or' ? 'Any of' : 'All of';
      return { label, join, rows, summary: groupSummary(rows, join) };
    }
  }
}

function termRow(term: Term, negated: boolean): SearchRow {
  const [yes, no] = LABELS[term.field ?? 'any']!;
  const kind: SearchValue['kind'] = term.field && term.field !== 'subject' ? 'address' : 'text';
  return { label: negated ? no : yes, values: [{ kind, text: term.value }], join: 'or' };
}

/** Inclusive days; an exclusive end moves by a day. */
function datesOf(range: Range): SearchDates {
  return {
    start: range.start && !range.startInclusive ? shift(range.start, 1) : range.start,
    end: range.end && !range.endInclusive ? shift(range.end, -1) : range.end,
  };
}

function shift(day: string, days: number): string {
  const at = new Date(day + 'T00:00:00Z');
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** "From a@x.com or b@x.com", "Subject has “offsite”". */
function phrase(row: SearchRow): string {
  const values = (row.values ?? []).map((v) => (v.kind === 'text' ? `“${v.text}”` : v.text));
  return `${row.label} ${values.join(` ${row.join ?? 'or'} `)}`;
}

/** Up to two rows in words, then how many more: "From a or sent to a, or 1 more". */
function groupSummary(rows: SearchRow[], join: Join): string {
  const shown = rows
    .slice(0, 2)
    .map((r) => (r.rows ? (r.summary ?? '') : r.dates ? r.label! : phrase(r)));
  const words = shown.map((s, i) => (i === 0 ? s : lower(s))).join(` ${join} `);
  const more = rows.length - shown.length;
  return more > 0 ? `${words}, ${join} ${more} more` : words;
}

/**
 * The list line: the field rows only, dates and groups left to the card. A
 * search of days alone names them ("received 26 Oct – 1 Nov"), so two such
 * permissions never read the same.
 */
function topSummary(rows: SearchRow[], join: Join, now: Date): string {
  const fields = rows.filter((r) => r.values);
  if (!fields.length) {
    const group = rows.find((r) => r.rows);
    const dates = rows.find((r) => r.dates)?.dates;
    return group?.summary ? lower(group.summary) : dates ? `received ${daysText(dates, now)}` : '';
  }
  const shown = fields.slice(0, 2).map((r) => lower(phrase(r)));
  const more = fields.length - shown.length;
  return shown.join(` ${join} `) + (more > 0 ? `, ${join} ${more} more` : '');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Inclusive days in words: "26 Oct – 1 Nov", the year on both ends when
 * either is not this year, "26 Oct" for one day, "since 26 Oct" and "until
 * 1 Nov" for an open end.
 */
function daysText(dates: SearchDates, now: Date): string {
  const year = [dates.start, dates.end].some(
    (d) => d && d.slice(0, 4) !== String(now.getUTCFullYear()),
  );
  const day = (d: string) =>
    `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}${year ? ' ' + d.slice(0, 4) : ''}`;
  if (dates.start && dates.end)
    return dates.start === dates.end
      ? `on ${day(dates.start)}`
      : `${day(dates.start)} – ${day(dates.end)}`;
  if (dates.start) return `since ${day(dates.start)}`;
  if (dates.end) return `until ${day(dates.end)}`;
  return 'on any day';
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

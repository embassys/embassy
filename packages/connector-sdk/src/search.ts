/**
 * The email search `read_email` takes: a checked subset of Lucene's classic
 * query syntax (https://lucene.apache.org/core/2_9_4/queryparsersyntax.html).
 * Every email connector reads the same syntax, so an owner approves one search whoever serves it.
 *
 * - `normalizeSearch`: one spelling per search, so the approval and every later
 *   call compare equal however the assistant spaced or cased the operators.
 * - `parseSearch`: the tree a connector turns into its provider's query.
 * - `searchMatches`: the check applied to each message before release. Field
 *   clauses (from, to, cc, subject, date) are decided from the message's
 *   headers; a free-text clause is unknown. A message is released unless the
 *   search is definitely false for it, so a provider that over-returns on a
 *   field cannot hand over mail the owner did not approve.
 *
 * Supported: words, `"phrases"`; `field:value` for from, to, cc, subject and
 * date; `AND` / `&&`, `OR` / `||`, `NOT` / `!`, required `+` and prohibited
 * `-`; parentheses; and date ranges `date:[2026-01-01 TO 2026-02-01]`
 * (inclusive) or `{… TO …}` (exclusive), with `*` for an open end. As in
 * Lucene, terms with no operator between them are alternatives unless marked
 * `+`. Wildcards, fuzzy `~`, boosts `^`, regexes and other fields are refused
 * rather than approximated.
 */
import * as z from 'zod';
import { ConnectorError } from './errors.ts';

export const SEARCH_FIELDS = ['from', 'to', 'cc', 'subject', 'date'] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];
export const MAX_SEARCH_LENGTH = 500;
const MAX_CLAUSES = 40;
const MAX_DEPTH = 8;

/** Why a search was refused; the reason is safe to show an assistant. */
export type SearchErrorReason =
  | 'query_invalid'
  | 'query_too_complex'
  | 'query_only_excludes'
  | 'query_field_unsupported'
  | 'query_field_group_unsupported'
  | 'query_range_unsupported'
  | 'query_operator_unsupported'
  | 'query_date_invalid';

function refuse(reason: SearchErrorReason): never {
  throw new ConnectorError('invalid_input', reason);
}

/** A date, as `YYYY-MM-DD`. */
export type Day = string;

export type SearchNode =
  | { type: 'term'; field: Exclude<SearchField, 'date'> | null; value: string; phrase: boolean }
  | {
      type: 'range';
      start: Day | null;
      end: Day | null;
      startInclusive: boolean;
      endInclusive: boolean;
    }
  | { type: 'not'; child: SearchNode }
  | { type: 'and'; children: SearchNode[] }
  | { type: 'or'; children: SearchNode[] };

type TokenKind = 'phrase' | 'open' | 'close' | 'lbrack' | 'rbrack' | 'and' | 'or' | 'bang' | 'word';
type Token = [TokenKind, string];

const TOKEN =
  /\s*(?:(?<phrase>"(?:[^"\\]|\\.)*")|(?<open>\()|(?<close>\))|(?<lbrack>[[{])|(?<rbrack>[\]}])|(?<and>&&)|(?<or>\|\|)|(?<bang>!(?=\S))|(?<word>[^\s()[\]{}"]+))/y;

function tokens(text: string): Token[] {
  const out: Token[] = [];
  let position = 0;
  while (position < text.length) {
    if (text.slice(position).trim() === '') break;
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(text);
    if (!match?.groups) refuse('query_invalid');
    position = TOKEN.lastIndex;
    const kind = (Object.keys(match.groups) as TokenKind[]).find(
      (k) => match.groups![k] !== undefined,
    )!;
    out.push([kind, match.groups[kind]!]);
  }
  return out;
}

function day(text: string): Day {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) refuse('query_date_invalid');
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text)
    refuse('query_date_invalid');
  return text;
}

function unquote(raw: string): string {
  const body = raw.slice(1, -1);
  if (body.includes('\\')) refuse('query_invalid');
  return body;
}

class Parser {
  private i = 0;
  private clauses = 0;
  private readonly tokens: Token[];
  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token | [null, null] {
    return this.tokens[this.i] ?? [null, null];
  }

  private take(): Token | [null, null] {
    const token = this.peek();
    this.i += 1;
    return token;
  }

  parse(): SearchNode {
    const node = this.disjunction(0);
    if (this.i !== this.tokens.length) refuse('query_invalid');
    return node;
  }

  private disjunction(depth: number): SearchNode {
    if (depth > MAX_DEPTH) refuse('query_too_complex');
    const required: SearchNode[] = [];
    const prohibited: SearchNode[] = [];
    const optional: SearchNode[] = [];
    for (;;) {
      const [kind, value] = this.peek();
      if (kind === null || kind === 'close') break;
      if (kind === 'or' || (kind === 'word' && value === 'OR')) {
        this.take();
        continue;
      }
      if (kind === 'and' || (kind === 'word' && value === 'AND')) {
        // Lucene's AND marks both neighbours required.
        this.take();
        if (optional.length) required.push(optional.pop()!);
        const [node, sign] = this.clause(depth);
        (sign === '-' ? prohibited : required).push(node);
        continue;
      }
      const [node, sign] = this.clause(depth);
      if (sign === '+') required.push(node);
      else if (sign === '-') prohibited.push(node);
      else optional.push(node);
    }
    const parts: SearchNode[] = [
      ...required,
      ...prohibited.map((child) => ({ type: 'not' as const, child })),
    ];
    if (optional.length) {
      // With required clauses present, Lucene treats the optional ones as
      // scoring only. For a filter that would be "match anything", so they are
      // kept as one more required alternative: narrower, never wider.
      parts.push(optional.length === 1 ? optional[0]! : { type: 'or', children: optional });
    }
    if (!parts.length) refuse('query_invalid');
    if (!required.length && !optional.length) refuse('query_only_excludes');
    return parts.length === 1 ? parts[0]! : { type: 'and', children: parts };
  }

  private clause(depth: number): [SearchNode, '+' | '-' | null] {
    const [kind, value] = this.peek();
    if (kind === 'bang' || (kind === 'word' && value === 'NOT')) {
      this.take();
      return [this.clauseBody(depth), '-'];
    }
    if (kind === 'word' && (value === '+' || value === '-')) {
      // A bare sign before a phrase or group: -"out of office", +(a b).
      this.take();
      const next = this.peek()[0];
      if (next !== 'phrase' && next !== 'open') refuse('query_invalid');
      return [this.clauseBody(depth), value];
    }
    if (kind === 'word' && '+-'.includes(value[0]!) && value.length > 1) {
      this.tokens[this.i] = ['word', value.slice(1)];
      return [this.clauseBody(depth), value[0] as '+' | '-'];
    }
    return [this.clauseBody(depth), null];
  }

  private clauseBody(depth: number): SearchNode {
    const [kind, value] = this.peek();
    if (kind === 'open') {
      this.take();
      const node = this.disjunction(depth + 1);
      if (this.take()[0] !== 'close') refuse('query_invalid');
      return node;
    }
    if (kind === 'phrase') {
      this.take();
      return this.term(null, unquote(value), true);
    }
    if (kind !== 'word') refuse('query_invalid');
    this.take();
    const colon = value.indexOf(':');
    if (colon >= 0) {
      const field = value.slice(0, colon).toLowerCase();
      const rest = value.slice(colon + 1);
      if (!(SEARCH_FIELDS as readonly string[]).includes(field)) refuse('query_field_unsupported');
      if (!rest) {
        const [next, nextValue] = this.peek();
        if (next === 'phrase') {
          this.take();
          return this.term(field as SearchField, unquote(nextValue), true);
        }
        if (next === 'lbrack') return this.range(field as SearchField);
        if (next === 'open') refuse('query_field_group_unsupported');
        refuse('query_invalid');
      }
      if (field === 'date') {
        const d = day(rest);
        return { type: 'range', start: d, end: d, startInclusive: true, endInclusive: true };
      }
      return this.term(field as SearchField, rest);
    }
    return this.term(null, value);
  }

  private range(field: SearchField): SearchNode {
    if (field !== 'date') refuse('query_range_unsupported');
    const [, opening] = this.take();
    const start = this.take();
    const to = this.take();
    const end = this.take();
    const closing = this.take();
    if (
      start[0] !== 'word' ||
      to[0] !== 'word' ||
      to[1] !== 'TO' ||
      end[0] !== 'word' ||
      closing[0] !== 'rbrack'
    )
      refuse('query_invalid');
    const low = start[1] === '*' ? null : day(start[1]);
    const high = end[1] === '*' ? null : day(end[1]);
    if (low && high && low > high) refuse('query_invalid');
    this.clauses += 1;
    return {
      type: 'range',
      start: low,
      end: high,
      startInclusive: opening === '[',
      endInclusive: closing[1] === ']',
    };
  }

  private term(field: SearchField | null, raw: string, phrase = false): SearchNode {
    this.clauses += 1;
    if (this.clauses > MAX_CLAUSES) refuse('query_too_complex');
    let value = raw.trim();
    // oxlint-disable-next-line no-control-regex
    if (!value || value.length > 200 || /[\u0000-\u001f]/.test(value)) refuse('query_invalid');
    if (field === 'date') refuse('query_invalid');
    // Wildcards, fuzzy, boosts and regexes have no Gmail equivalent.
    if (!phrase && /[*?~^\\/]/.test(value)) refuse('query_operator_unsupported');
    if (/["\\]/.test(value)) refuse('query_invalid');
    if (field === 'from' || field === 'to' || field === 'cc') value = value.toLowerCase();
    return { type: 'term', field, value, phrase: phrase || value.includes(' ') };
  }
}

/** Parses a search, or throws `ConnectorError('invalid_input', <SearchErrorReason>)`. */
export function parseSearch(text: string): SearchNode {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_SEARCH_LENGTH) refuse('query_invalid');
  return new Parser(tokens(trimmed)).parse();
}

const quoted = (value: string) => `"${value}"`;

/** One spelling per search: explicit operators, quoted values, fixed order. */
export function canonicalSearch(node: SearchNode): string {
  switch (node.type) {
    case 'term': {
      const value =
        node.phrase || !/^[\p{L}\p{N}_.@+-]+$/u.test(node.value) ? quoted(node.value) : node.value;
      return node.field ? `${node.field}:${value}` : value;
    }
    case 'range':
      return (
        `date:${node.startInclusive ? '[' : '{'}${node.start ?? '*'} TO ` +
        `${node.end ?? '*'}${node.endInclusive ? ']' : '}'}`
      );
    case 'not':
      return `NOT ${group(node.child)}`;
    case 'and':
      return node.children.map(group).join(' AND ');
    case 'or':
      return node.children.map(group).join(' OR ');
  }
}

function group(node: SearchNode): string {
  const text = canonicalSearch(node);
  return node.type === 'and' || node.type === 'or' ? `(${text})` : text;
}

/** The canonical spelling of a search. */
export function normalizeSearch(text: string): string {
  return canonicalSearch(parseSearch(text));
}

/** What the release check reads of one message. */
export interface SearchedMessage {
  from: string | null;
  to: string[];
  cc: string[];
  subject: string | null;
  /** When it was received, ISO 8601. */
  date: string | null;
}

/** True, false or null (unknown) for one message's headers. */
function evaluate(node: SearchNode, message: SearchedMessage): boolean | null {
  switch (node.type) {
    case 'term': {
      if (node.field === null) return null;
      if (node.field === 'subject')
        return (message.subject ?? '').toLowerCase().includes(node.value.toLowerCase());
      const addresses = node.field === 'from' ? [message.from ?? ''] : message[node.field];
      return addresses.some((a) => a.toLowerCase().includes(node.value));
    }
    case 'range': {
      if (!message.date) return null;
      const received = new Date(message.date);
      if (Number.isNaN(received.getTime())) return null;
      const d = received.toISOString().slice(0, 10);
      if (node.start && (d < node.start || (d === node.start && !node.startInclusive)))
        return false;
      if (node.end && (d > node.end || (d === node.end && !node.endInclusive))) return false;
      return true;
    }
    case 'not': {
      const value = evaluate(node.child, message);
      return value === null ? null : !value;
    }
    case 'and': {
      const values = node.children.map((c) => evaluate(c, message));
      if (values.includes(false)) return false;
      return values.includes(null) ? null : true;
    }
    case 'or': {
      const values = node.children.map((c) => evaluate(c, message));
      if (values.includes(true)) return true;
      return values.includes(null) ? null : false;
    }
  }
}

/** Whether a fetched message may be released under this approved search. */
export function searchMatches(node: SearchNode, message: SearchedMessage): boolean {
  return evaluate(node, message) !== false;
}

/**
 * Whether every word of `approved` begins a word of `asked`, in order: the
 * words before the last are equal and the last starts the next one. `rep`
 * begins `report` and `"march rep"` begins `"march reports"`; `rep` does not
 * begin `prep`.
 */
export function wordsBegin(approved: string, asked: string): boolean {
  const want = approved.toLowerCase().split(/\s+/).filter(Boolean);
  const have = asked.toLowerCase().split(/\s+/).filter(Boolean);
  if (want.length === 0) return false;
  const last = want.length - 1;
  for (let k = 0; k + last < have.length; k++) {
    if (want.every((w, i) => (i === last ? have[k + i]!.startsWith(w) : have[k + i] === w)))
      return true;
  }
  return false;
}

/** Whether a date range lies inside another, ends included or not. */
function within(
  asked: Extract<SearchNode, { type: 'range' }>,
  approved: Extract<SearchNode, { type: 'range' }>,
): boolean {
  const startOk =
    approved.start === null ||
    (asked.start !== null &&
      (asked.start > approved.start ||
        (asked.start === approved.start && (approved.startInclusive || !asked.startInclusive))));
  const endOk =
    approved.end === null ||
    (asked.end !== null &&
      (asked.end < approved.end ||
        (asked.end === approved.end && (approved.endInclusive || !asked.endInclusive))));
  return startOk && endOk;
}

/**
 * Whether every message `asked` finds is one `approved` finds, so an approval
 * of `approved` covers it without asking again (D248). It may keep the
 * approved search and add conditions, drop alternatives, shorten a date range,
 * or make a word longer from its start (`wordsBegin`) in the same field.
 * It answers false whenever it cannot tell: an approval is never widened.
 */
export function searchImplies(asked: SearchNode, approved: SearchNode): boolean {
  if (approved.type === 'and') return approved.children.every((c) => searchImplies(asked, c));
  if (asked.type === 'or') return asked.children.every((c) => searchImplies(c, approved));
  if (asked.type === 'and' && asked.children.some((c) => searchImplies(c, approved))) return true;
  if (approved.type === 'or' && approved.children.some((c) => searchImplies(asked, c))) return true;
  if (asked.type === 'term' && approved.type === 'term')
    return asked.field === approved.field && wordsBegin(approved.value, asked.value);
  if (asked.type === 'range' && approved.type === 'range') return within(asked, approved);
  // What the approval leaves out stays left out exactly: under NOT, a longer
  // word would leave out less (NOT report keeps mail that only says rep).
  if (asked.type === 'not' && approved.type === 'not')
    return canonicalSearch(asked.child) === canonicalSearch(approved.child);
  return false;
}

/** The reason a search is refused, or null when it is supported. */
export function searchProblem(text: string): SearchErrorReason | null {
  try {
    parseSearch(text);
    return null;
  } catch (error) {
    if (error instanceof ConnectorError && error.detail) return error.detail as SearchErrorReason;
    throw error;
  }
}

/**
 * An input field taking a search: refused with its reason when unsupported,
 * otherwise rewritten to the canonical spelling, so the approval and the call
 * see the same search.
 */
export const emailSearch = z
  .string()
  .min(1)
  .max(MAX_SEARCH_LENGTH)
  .refine((value) => searchProblem(value) === null, {
    error: (issue) => searchProblem(String(issue.input)) ?? 'query_invalid',
    abort: true,
  })
  .overwrite(normalizeSearch);

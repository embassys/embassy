// A Google Doc's text as read_doc returns it: Markdown-ish lines ("# heading",
// "- item", "| a | b |" table rows, plain paragraphs). Parsed into a few plain
// block shapes that the card draws as text nodes. No HTML passes through, and
// a link keeps only its words: nothing in a document opens anything.
import { connectorForUrl, linkingConnector, presentation } from "./presentation.ts";

export type Span = { text: string; bold?: boolean; italic?: boolean; code?: boolean };
export type Block =
  | { kind: "heading"; level: number; spans: Span[] }
  | { kind: "list"; ordered: boolean; items: { depth: number; spans: Span[] }[] }
  | { kind: "table"; header: Span[][] | null; rows: Span[][][] }
  | { kind: "quote"; spans: Span[] }
  | { kind: "code"; text: string }
  | { kind: "rule" }
  | { kind: "paragraph"; spans: Span[] };

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+•]\s+(.*)$/;
const NUMBERED = /^(\s*)\d{1,9}[.)]\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE = /^\s*\|.*\|\s*$/;
const DIVIDER = /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{0,}:?\s*\|?\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** Inline emphasis, code and links, as spans of plain text. */
export function spans(line: string): Span[] {
  const out: Span[] = [];
  const push = (text: string, style: Omit<Span, "text"> = {}) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && !last.bold && !last.italic && !last.code && !style.bold && !style.italic && !style.code) last.text += text;
    else out.push({text, ...style});
  };
  // `code`, **bold**, __bold__, *italic*, _italic_, [words](address), \escape
  const token = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?!\w)|(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w])|!?\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))*\)|\\([\\`*_{}[\]()#+\-.!|>~])/g;
  let at = 0;
  for (let match = token.exec(line); match; match = token.exec(line)) {
    push(line.slice(at, match.index));
    const [, code, bold, bold2, italic, italic2, link, escaped] = match;
    const strong = bold ?? bold2, emphasis = italic ?? italic2;
    if (code !== undefined) push(code, {code: true});
    else if (strong !== undefined) {
      for (const inner of spans(strong)) push(inner.text, {...inner, bold: true});
    } else if (emphasis !== undefined) {
      for (const inner of spans(emphasis)) push(inner.text, {...inner, italic: true});
    } else if (link !== undefined) for (const inner of spans(link)) push(inner.text, inner);
    else if (escaped !== undefined) push(escaped);
    at = token.lastIndex;
  }
  push(line.slice(at));
  return out;
}

function cells(line: string) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map(cell => spans(cell.trim().replace(/\\\|/g, "|")));
}

/** The document's text as blocks. Unknown shapes are paragraphs. */
export function docBlocks(text: string | undefined | null): Block[] {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  // Each loop reads the line at i and stops past the last one.
  for (let line = lines[i]; line !== undefined; line = lines[i]) {
    if (!line.trim()) { i++; continue; }
    if (FENCE.test(line)) {
      const fence = line.trim().slice(0, 3), body: string[] = [];
      for (let next = lines[++i]; next !== undefined && !next.trim().startsWith(fence); next = lines[++i]) body.push(next);
      i++;
      blocks.push({kind: "code", text: body.join("\n")});
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const [, marks = "", words = ""] = heading;
      blocks.push({kind: "heading", level: marks.length, spans: spans(words)}); i++; continue;
    }
    if (RULE.test(line)) { blocks.push({kind: "rule"}); i++; continue; }
    if (TABLE.test(line)) {
      const rows: Span[][][] = [];
      let header: Span[][] | null = null;
      for (let next: string | undefined = line; next !== undefined && TABLE.test(next); next = lines[++i]) {
        if (DIVIDER.test(next)) { if (rows.length === 1 && !header) header = rows.pop() ?? null; continue; }
        rows.push(cells(next));
      }
      blocks.push({kind: "table", header, rows});
      continue;
    }
    const listed = BULLET.exec(line) || NUMBERED.exec(line);
    if (listed) {
      const ordered = !BULLET.test(line);
      const items: { depth: number; spans: Span[] }[] = [];
      for (let next: string | undefined = line; next !== undefined; next = lines[++i]) {
        const item = (ordered ? NUMBERED : BULLET).exec(next);
        if (!item) break;
        const [, indent = "", words = ""] = item;
        items.push({depth: Math.min(Math.floor(indent.replace(/\t/g, "  ").length / 2), 4), spans: spans(words)});
      }
      blocks.push({kind: "list", ordered, items});
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      for (let next: string | undefined = line; next !== undefined && /^\s*>/.test(next); next = lines[++i]) quoted.push(next.replace(/^\s*>\s?/, ""));
      blocks.push({kind: "quote", spans: spans(quoted.join("\n"))});
      continue;
    }
    // A paragraph runs until a blank line or another kind of block.
    const para: string[] = [];
    for (let next: string | undefined = line; next !== undefined; next = lines[++i]) {
      if (!next.trim() || (para.length && (HEADING.test(next) || TABLE.test(next) || BULLET.test(next) || NUMBERED.test(next)
        || RULE.test(next) || FENCE.test(next) || /^\s*>/.test(next)))) break;
      para.push(next);
    }
    blocks.push({kind: "paragraph", spans: spans(para.join("\n"))});
  }
  return blocks;
}

// Whether a document's own link opens for the person using the assistant.
// The server says so per document shown (view.can_open, aligned with the
// records: a listing's entries, or the one document opened or written). A
// link Google would answer with its request-access page is not offered.

/** True only where the server said this document's link opens. */
export function docOpens(canOpen: unknown, index: number): boolean {
  return Array.isArray(canOpen) && canOpen[index] === true;
}

/**
 * A document's https address on its connector's own site (the origin of the
 * catalog's `link`, docs.google.com for Google Docs), or undefined. A result
 * sent without a presentation is matched against Google Docs as before.
 */
export function docUrl(url: unknown): string | undefined {
  if (presentation()) return connectorForUrl(url) ? (url as string) : undefined;
  return typeof url === "string" && /^https:\/\/docs\.google\.com\/\S*$/.test(url) ? url : undefined;
}

/** In place of the link: who can open it, naming the owner by first name. */
export function onlySharedNote(owner?: string): string {
  const first = owner && !owner.startsWith("@") ? owner.trim().split(/\s+/)[0] : "";
  return `Only people ${first || "its owner"} shares it with can open it in ${linkingConnector()?.display_name ?? "Google Docs"}.`;
}

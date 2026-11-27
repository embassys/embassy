/**
 * Helpers every connector and the core share: the one way provider markup
 * becomes plain text, addresses from a header, a page cursor input, and
 * bounded concurrency.
 */
import * as z from 'zod';

const DROP_ELEMENTS = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const BREAK = /<br\b[^>]*\/?>/gi;
const BLOCK_END = /<\/(p|div|tr|table|ul|ol|li|h[1-6]|blockquote|section|article|pre)\s*>/gi;
const TAG = /<[^>]+>/g;
/** A link target kept as text: a web or mail address with no spaces, quotes or angle brackets. */
const LINK_TARGET = /^(?:https?:\/\/|mailto:)[^\s<>"'`]+$/i;
/** An anchor with an `href`, quoted either way or not at all, and the markup it wraps. */
const ANCHOR =
  /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
/**
 * An address in angle brackets, as plain text writes a link (`Read it
 * <https://example.com/a>`, Outlook's `Read it<https://…>`) or a sender
 * (`Kai <kai@example.com>`). Not a tag, so it is kept without its brackets.
 */
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>"'`]+|[^\s<>"'`@]+@[^\s<>"'`@]+\.[^\s<>"'`@]+)>/gi;
// oxlint-disable-next-line no-control-regex -- removing control characters is the point.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Named, decimal and hexadecimal character references; a code point out of range is a space. */
function unescapeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    }
    return NAMED[body.toLowerCase()] ?? entity;
  });
}

/** A mail link as the address it writes to: `mailto:kai@example.com?subject=Hi` is `kai@example.com`. */
function mailAddress(target: string): string {
  return target.replace(/^mailto:/i, '').replace(/\?.*$/, '');
}

/** The alternative text of the first image an anchor wraps, for a link that is only a picture. */
const IMAGE_ALT = /<img\b[^>]*?\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
/** Marks where a finished link goes back once the rest of the text is flattened. */
const HELD = /\uE000(\d+)\uE001/g;

/** Words as a Markdown link's text: one line, with its brackets and backslashes escaped. */
function linkWords(words: string): string {
  return words.replace(/[\\[\]]/g, (c) => `\\${c}`);
}

/**
 * An anchor as a Markdown link (D241): `<a href="https://example.com/a">Read
 * it</a>` is `[Read it](https://example.com/a)`, its words flattened onto one
 * line (a picture's alternative text when it has no words) and its target an
 * `http`, `https` or `mailto` address with no spaces, quotes or angle brackets,
 * with `(` and `)` percent-encoded so the link ends where it should. Words that
 * are the address, or none at all, give the address alone; any other target is
 * dropped and only the words are kept. Null keeps the words as they are.
 */
function anchorLink(raw: string, inner: string): string | null {
  const target = unescapeEntities(raw.trim());
  if (!LINK_TARGET.test(target)) return null;
  const mail = /^mailto:/i.test(target);
  const flat = (value: string) =>
    unescapeEntities(value.replace(TAG, ' '))
      .replace(TAG, ' ')
      .replace(CONTROL, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  let words = flat(inner);
  if (!words) {
    const alt = IMAGE_ALT.exec(inner);
    words = alt ? flat(alt[1] ?? alt[2] ?? '') : '';
  }
  const shown = mail ? mailAddress(target) : target;
  const bare = (value: string) =>
    value
      .toLowerCase()
      .replace(/^(?:https?:\/\/|mailto:)/, '')
      .replace(/\/$/, '');
  if (!words || bare(words) === bare(shown)) return ` ${shown} `;
  const href = target.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[${linkWords(words)}](${href})`;
}

/**
 * Provider text as plain words: scripts, styles and templates dropped, a
 * link kept as Markdown (`[Read it](https://example.com/a)`, D241), and plain
 * text's address in angle brackets (`Read it <https://…>`) without them,
 * other markup reduced to the words it wrapped with the line and paragraph breaks its
 * blocks implied, character references decoded (and any tag they spell removed
 * again, so `&lt;script&gt;` never comes out looking live), control characters
 * gone and runs of spaces and blank lines collapsed. An email's HTML body and
 * every string of a read's records go through this one function.
 */
export function flattenMarkup(value: string): string {
  // Finished links wait aside, so decoding and tag removal never touch them twice.
  const held: string[] = [];
  let text = value
    .replace(/[\uE000\uE001]/g, ' ')
    .replace(DROP_ELEMENTS, ' ')
    .replace(ANCHOR, (_m, double?: string, single?: string, bare?: string, inner = '') => {
      const link = anchorLink(double ?? single ?? bare ?? '', inner);
      if (link === null) return inner;
      held.push(link);
      return `\uE000${held.length - 1}\uE001`;
    })
    .replace(
      AUTOLINK,
      (_m, target: string) => ` ${/^mailto:/i.test(target) ? mailAddress(target) : target} `,
    );
  text = text.replace(BREAK, '\n').replace(BLOCK_END, '\n\n').replace(TAG, ' ');
  // After the tags, so a literal "&lt;script&gt;" does not become a live-looking tag.
  text = unescapeEntities(text).replace(TAG, ' ');
  return text
    .replace(CONTROL, ' ')
    .replace(/[ \t\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(HELD, (_m, index: string) => held[Number(index)] ?? '')
    .replace(/ {2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

/** The addresses in a To or Cc header, lower-cased. */
export function addresses(value: string | undefined): string[] {
  if (!value) return [];
  return [...value.matchAll(/[^\s<>,;"()]+@[^\s<>,;"()]+/g)].map((m) => m[0].toLowerCase());
}

/** A read's page cursor input of at most `max` characters, as every paged tool takes it. */
export function cursorInput(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .optional()
    .describe(
      'To read the next page: data.next_cursor from the previous result of this same call, with the same other inputs. Leave it out for the first page.',
    );
}

/** Calls `work` on each item with at most `limit` running at once, keeping the order. */
export async function bounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
}

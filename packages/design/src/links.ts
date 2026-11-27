/**
 * Links in provider text, as parts to draw: Markdown links (`[Read it](https://…)`,
 * as the server writes an email's anchors, D241) and bare web and mail
 * addresses. The MCP card and the web app both draw record text with it, so a
 * link reads the same in each. Pure functions over strings, no DOM.
 */

/** A link's words as shown, where it leads, and the address its title gives in full. */
export type Link = { text: string; href: string; title: string };
export type LinkPart = string | Link;

// A Markdown link to a web or mail address, its words with `\[`, `\]` and `\\`
// escaped; a web address up to the next space, quote or angle bracket; or a mail address.
const FOUND = new RegExp(
  [
    /\[((?:\\[\\[\]]|[^\\[\]\n])+)\]\(((?:https?:\/\/|mailto:)[^\s()<>"'`]+)\)/.source,
    /\bhttps?:\/\/[^\s<>"'`]+/.source,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/.source,
  ].join('|'),
  'gi',
);
const CLOSING: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/**
 * A web address without the punctuation that ends the sentence around it:
 * `(see https://example.com/a).` keeps `https://example.com/a`, while a closing
 * bracket the address opened itself (`https://example.com/wiki/A_(b)`) stays.
 */
function trimmed(found: string): string {
  let end = found.length;
  while (end > 0) {
    const last = found[end - 1]!;
    if (/[.,;:!?'"*_~]/.test(last)) {
      end--;
      continue;
    }
    const opening = CLOSING[last];
    if (opening) {
      const head = found.slice(0, end);
      if (head.split(opening).length - 1 < head.split(last).length - 1) {
        end--;
        continue;
      }
    }
    break;
  }
  return found.slice(0, end);
}

/** Where a link may lead: http(s) and mail addresses only, as the browser parses them. */
export function safeHref(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An address as a reader needs to see it: a mail address as itself, a web
 * address as its host and the start of its path, `example.com/news/…`, so a
 * long tracking address never fills the message. The title keeps it whole.
 */
export function shortAddress(href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (url.protocol === 'mailto:') return decodeURIComponent(url.pathname);
  const host = url.host.replace(/^www\./i, '');
  const [first, ...rest] = url.pathname.split('/').filter(Boolean);
  const more = rest.length > 0 || !!url.search || !!url.hash;
  if (!first) return more ? `${host}/…` : host;
  let start = first;
  try {
    start = decodeURIComponent(first);
  } catch {
    /* Shown as written. */
  }
  if (start.length > 24) return `${host}/${start.slice(0, 20)}…`;
  return `${host}/${start}${more ? '/…' : ''}`;
}

// Words that name a place themselves (`example.com`, `https://…`, an address).
const ADDRESS_LIKE =
  /^(?:[a-z][a-z0-9+.-]*:\/*)?(?:[^\s@/]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]\S*)?$/i;
const bareOf = (value: string) =>
  value
    .toLowerCase()
    .replace(/^(?:https?:\/\/|mailto:)/, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');

/**
 * The words a Markdown link shows. Words that look like an address but are not
 * where it leads (`[bank.example](https://elsewhere.example)`) are replaced by
 * the real one, shortened, so a link never shows one place and opens another.
 */
function shownWords(words: string, href: string): string {
  if (!ADDRESS_LIKE.test(words)) return words;
  return bareOf(words) === bareOf(href) || bareOf(`mailto:${words}`) === bareOf(href)
    ? words
    : shortAddress(href);
}

/** Text split into its words and its links, in order. */
export function linkParts(text: string): LinkPart[] {
  const parts: LinkPart[] = [];
  let last = 0;
  const push = (at: number, end: number, link: Link) => {
    if (at > last) parts.push(text.slice(last, at));
    parts.push(link);
    last = end;
  };
  for (const match of text.matchAll(FOUND)) {
    const [found, words, target] = match;
    const at = match.index;
    if (words !== undefined && target !== undefined) {
      const href = safeHref(target);
      if (!href) continue;
      push(at, at + found.length, {
        text: shownWords(words.replace(/\\([\\[\]])/g, '$1').trim(), href),
        href,
        title: href,
      });
      continue;
    }
    const mail = !/^https?:/i.test(found);
    const shown = mail ? found.replace(/\.+$/, '') : trimmed(found);
    const href = safeHref(mail ? `mailto:${shown}` : shown);
    if (!href || !shown) continue;
    push(at, at + shown.length, {
      text: mail ? shown : shortAddress(href),
      href,
      title: mail ? shown : href,
    });
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

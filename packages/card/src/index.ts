/**
 * The MCP App card, one resource for every tool: it follows a request
 * while the person decides, then shows what they shared or what was done.
 * `card.ts` is generated from `app/` by `pnpm --filter @embassys/card build`.
 */
import { EMBASSYS_WORDMARK } from '@embassys/design/wordmark';
import { DEFAULT_BRAND } from '../app/default-brand.ts';
import { VERSION_URI } from '../app/uris.ts';
import { CARD_BUILD, CARD_COMPACT_HTML, CARD_COMPACT_URI, CARD_HTML, CARD_URI } from './card.ts';

export { CARD_BUILD, CARD_COMPACT_HTML, CARD_COMPACT_URI, CARD_HTML, CARD_URI, DEFAULT_BRAND };

/**
 * Which build of the card: `readable` (not minified, the default) or
 * `compact` (the same code minified), for hosts that do not read a card as
 * large as the readable one (D286).
 */
export type CardBuild = 'readable' | 'compact';

/** The card's URI in `build`. */
export const cardUri = (build: CardBuild = 'readable') =>
  build === 'compact' ? CARD_COMPACT_URI : CARD_URI;

/** The card asks this resource whether a newer card was deployed, and says so. */
export { VERSION_URI };

/** The card's title for hosts, with the server's brand (D89). */
export const cardTitle = (brand: string = DEFAULT_BRAND) => `${brand} request`;

/** What the card shows, for hosts and the model, with the server's brand. */
export const cardDescription = (brand: string = DEFAULT_BRAND) =>
  `Shows the progress of ${/^[aeiou]/i.test(brand) ? 'an' : 'a'} ${brand} request: waiting for the person to approve it, ` +
  'then the records they shared (emails, events, documents, a location) or the result ' +
  'of the action.';

export const CARD_TITLE = cardTitle();
export const CARD_DESCRIPTION = cardDescription();

const escape = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c,
  );

/** The brand a card is served with: a name, and the wordmark the server names. */
export interface CardBrand {
  name: string;
  /** `EMBASSYS_WORDMARK` draws Embassys' outlines; any other, or none, the name as text (D113). */
  wordmark?: string | undefined;
}

/**
 * The card's page with the server's brand in its title, its first words and
 * the wordmark, which the card reads from the page; Embassys' own without
 * one. A brand draws Embassys' outlines only with Embassys' wordmark, and
 * its name as text otherwise: the card loads no images. The resource's URI
 * stays the build's: a server names one brand for every card it serves.
 * Both builds carry the same build id, which the card compares with the
 * version resource's.
 */
export function cardHtml(
  brand: string | CardBrand = DEFAULT_BRAND,
  build: CardBuild = 'readable',
): string {
  const page = build === 'compact' ? CARD_COMPACT_HTML : CARD_HTML;
  const given = typeof brand === 'string' ? { name: brand } : brand;
  const logo =
    given.wordmark === EMBASSYS_WORDMARK || (typeof brand === 'string' && brand === DEFAULT_BRAND);
  if (logo && given.name === DEFAULT_BRAND) return page;
  const name = escape(given.name);
  const wordmark = logo ? '' : '\n<meta name="embassys-wordmark" content="text">';
  return page
    .replace(
      '<title>Embassys request</title>',
      `<meta name="embassys-brand" content="${name}">${wordmark}\n<title>${name} request</title>`,
    )
    .replace(
      '<h1 id="status">Connecting to Embassys</h1>',
      `<h1 id="status">Connecting to ${name}</h1>`,
    );
}

/** The version resource's JSON: deployment metadata only, never provider results. */
export function versionJson(build: CardBuild = 'readable'): string {
  return JSON.stringify({ schema_version: 1, build: CARD_BUILD, resource_uri: cardUri(build) });
}

export { fromEmbassy } from './embassy.ts';

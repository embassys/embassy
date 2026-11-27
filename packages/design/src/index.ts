/**
 * The Embassys design system for the server's pages: the islands-on-the-sea
 * tokens, its stylesheets, fonts and art (served from `ASSETS`), and the J2
 * wordmark and island drawn as HTML strings for pages rendered on the server.
 * The files in styles/, fonts/, art/ and tokens.json are shared with the
 * Embassys apps' web app, so both look the same; keep them in step with it.
 */
import { AFTER, B_OFFSET, BEFORE, FLAG, MARK_VIEWBOX, PENNANT, VIEWBOX } from './brand.ts';
import { BRAND_ICONS, type BrandIconName } from './brandIcons.ts';
import { B_WITH_EYES } from './eyes.ts';
import { EMBASSYS_WORDMARK } from './wordmark.ts';

export { ASSETS, STYLESHEET } from './assets.ts';
export { EMBASSYS_WORDMARK } from './wordmark.ts';
export type { Asset } from './types.ts';
export { BRAND_ICONS, type BrandIconName };

/** Fonts the first paint needs, worth a preload link. */
export const FONT_PRELOADS = [
  '/assets/landing/fonts/inter-latin.woff2',
  '/assets/landing/fonts/familjen-grotesk-600-latin.woff2',
];

/**
 * The favicon of a server whose brand names none: a plain doorway on a
 * neutral square, nobody's brand.
 */
export const FAVICON = '/assets/app/art/server-mark.svg';

/** Embassys' own favicon, the b, for a deployment that shows Embassys' brand (`brand.favicon`). */
export const EMBASSYS_FAVICON = '/assets/app/art/favicon.svg';

const paths = (list: string[]) => list.map((d) => `<path d="${d}"/>`).join('');

const theB = `<path d="${B_WITH_EYES}" fill="currentColor" fill-rule="evenodd"/><path d="${PENNANT}" fill="${FLAG}"/>`;

/** The wordmark, as the web app's `Wordmark` draws it: letters in the text colour, eyes cut out. */
export function wordmark(className = ''): string {
  return `<span class="wmark ${className}"><svg class="wm-svg" viewBox="${VIEWBOX}" role="img" aria-label="Embassys"><g fill="currentColor">${paths(BEFORE)}</g><g transform="translate(${B_OFFSET} 0)">${theB}</g><g fill="currentColor">${paths(AFTER)}</g></svg></span>`;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A brand's name as its wordmark: the text in the brand type, as `.wmark` sets it. */
export function textWordmark(name: string, className = ''): string {
  return `<span class="wmark ${className}">${escapeHtml(name)}</span>`;
}

/**
 * A brand's wordmark (D113): Embassys' outlines for `EMBASSYS_WORDMARK`,
 * another image read as the name, or the name in the brand type.
 */
export function brandWordmark(brand: { name: string; wordmark?: string }, className = ''): string {
  if (brand.wordmark === EMBASSYS_WORDMARK) return wordmark(className);
  if (brand.wordmark)
    return `<span class="wmark ${className}"><img class="wm-svg" src="${escapeHtml(brand.wordmark)}" alt="${escapeHtml(brand.name)}"></span>`;
  return textWordmark(brand.name, className);
}

/** The b on its own, for small places. */
export function mark(className = ''): string {
  return `<svg class="mark ${className}" viewBox="${MARK_VIEWBOX}" role="img" aria-label="Embassys">${theB}</svg>`;
}

/** One of the brand's line icons, in the text colour. */
export function brandIcon(name: BrandIconName, className = ''): string {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BRAND_ICONS[name]}</svg>`;
}

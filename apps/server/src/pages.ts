/**
 * The pages the server serves itself beside the web app, which has none
 * of them: changing a password, privacy, terms and short messages. Plain HTML in the app's design
 * (`@embassys/design`: its stylesheet) under the server's brand
 * (its name, wordmark, icon and stylesheet, D113), with one inline script
 * each, allowed by a per-response nonce.
 */
import type { Brand } from '@embassys/contracts';
import { brandWordmark, FAVICON, FONT_PRELOADS, STYLESHEET } from '@embassys/design';
import type { Context } from 'hono';

export function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export interface Page {
  html: string;
  nonce: string;
}

/** Answers with a page, its script allowed by the page's nonce and nothing else. */
export function render(c: Context, page: Page, status: 200 | 400 | 503 = 200): Response {
  return c.html(page.html, status, {
    'content-security-policy': `default-src 'none'; script-src 'nonce-${page.nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
}

export interface LayoutOptions {
  /** A wider column, for pages of several cards. */
  wide?: boolean;
  /** The body is its own cards; otherwise it goes in one. */
  cards?: boolean;
  /**
   * One card on the sea, as the app's sign-in page (D194): for pages outside
   * the signed-in app, such as a link that no longer works.
   */
  sea?: boolean;
  /** On the sea, the deployment's own brand above the card; without one, nothing (D194). */
  mark?: boolean;
}

/**
 * The server's own controls (forms, lists, copy boxes) drawn with the web
 * app's tokens and its button, field and notice looks, until each page moves
 * into the web app. The `@embassys/design` stylesheet supplies the rest.
 */
const PAGE_CSS = `
.pages h1 { font-family: var(--f-disp); font-size: 28px; font-weight: 600; letter-spacing: -0.02em; line-height: 1.15; margin: 0 0 8px; }
.pages h2 { font-size: 17px; font-weight: 600; letter-spacing: -0.01em; margin: 0 0 10px; }
.pages p { margin: 0 0 14px; }
.pages a { color: var(--lagoon); text-decoration: none; }
.pages a:hover { text-decoration: underline; text-underline-offset: 3px; }
.pages .card { padding: 22px 24px; overflow: visible; }
.pages section.card { margin: 0 0 16px; }
.pages .muted { color: var(--muted); font-size: 13.5px; }
.pages button, .pages .button { display: flex; justify-content: center; align-items: center; gap: 8px; width: 100%; margin: 12px 0 0; padding: 12px 18px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font: 500 15px/1.2 var(--f-ui); text-align: center; text-decoration: none; cursor: pointer; transition: border-color var(--t-fast) ease, background var(--t-fast) ease; }
.pages button:hover, .pages .button:hover { border-color: var(--muted); text-decoration: none; }
.pages button:focus-visible, .pages .button:focus-visible, .pages input:focus-visible, .pages select:focus-visible, .pages summary:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.pages button.primary, .pages .button.primary { background: var(--lagoon); border-color: var(--lagoon); color: var(--on-lagoon); }
.pages button.primary:hover, .pages .button.primary:hover { background: color-mix(in srgb, var(--lagoon) 88%, var(--ink)); }
.pages form.inline { display: inline; }
.pages form.inline button, .pages button.small, .pages .button.small { display: inline-flex; width: auto; margin: 0 0 0 6px; padding: 7px 12px; font-size: 13px; }
.pages label { display: block; margin: 14px 0 0; font-size: 13.5px; font-weight: 500; color: var(--muted); }
.pages label.check { display: flex; gap: 10px; align-items: center; font-weight: 400; font-size: 15px; color: var(--ink); }
.pages label.check input { width: auto; margin: 0; accent-color: var(--lagoon); }
.pages input, .pages select { display: block; width: 100%; margin: 6px 0 0; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font: 14.5px var(--f-ui); }
.pages input[type="radio"], .pages input[type="checkbox"] { accent-color: var(--lagoon); }
.pages ul { list-style: none; padding: 0; margin: 0 0 8px; }
.pages li { padding: 12px 0; border-top: 1px solid var(--line); display: flex; justify-content: space-between; gap: 12px; align-items: center; }
.pages li:first-child { border-top: 0; }
.pages ul.plain { list-style: disc; padding-left: 20px; margin: 0 0 14px; }
.pages ul.plain li { display: list-item; border: 0; padding: 4px 0; }
.pages ol { padding-left: 20px; margin: 0 0 14px; }
.pages ol li { display: list-item; border: 0; padding: 4px 0; }
.pages code { overflow-wrap: anywhere; }
.pages hr { border: 0; border-top: 1px solid var(--line); margin: 20px 0; }
.pages .error { color: var(--flag); min-height: 1.5em; margin: 12px 0 0; font-size: 14px; }
.pages .notice { background: var(--lagoon-soft); }
.pages .notice.error { background: var(--flag-soft); color: var(--ink); min-height: 0; margin: 0 0 14px; }
.pages .copy { display: flex; gap: 8px; align-items: center; margin: 6px 0 0; }
.pages .copy code { flex: 1; min-width: 0; padding: 10px 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
.pages .copy button { width: auto; margin: 0; padding: 9px 14px; font-size: 13.5px; }
.pages .row-actions { white-space: nowrap; }
.pages .step-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
.pages .step-head label.check { margin: 0; font-size: 13.5px; white-space: nowrap; }
.pages figure { margin: 14px 0 0; }
.pages figure img { display: block; max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: 12px; }
.pages details { margin: 14px 0 0; font-size: 14px; }
.pages summary { cursor: pointer; color: var(--lagoon); }
.pages details dt { font-weight: 500; margin: 8px 0 0; }
.pages details dd { margin: 2px 0 0; color: var(--muted); }
.main .pages { padding-top: 30px; }
.gate-card.pages h1 { font: 600 22px/1.2 var(--f-disp); letter-spacing: -.01em; margin: 0 0 8px; }
.gate-card.pages p { color: var(--muted); font-size: 14.5px; max-width: 36ch; }
.gate-card.pages form, .gate-card.pages .error { width: 100%; text-align: left; }
.gate-card.pages button, .gate-card.pages .button { min-height: 48px; margin-top: 6px; font-weight: 600; }
.gate-card.pages button.primary, .gate-card.pages .button.primary { background: var(--accent-solid); border-color: var(--accent-solid); color: var(--on-lagoon); }
`;

/** The header: the wordmark, back to the server's start. */
function header(brand: Brand): string {
  return `<header class="topbar"><div class="nav appnav"><a href="/" class="brand-link" aria-label="${escape(brand.name)}, Home">${brandWordmark(brand)}</a></div></header>`;
}

export function layout(
  title: string,
  body: string,
  script: string,
  brand: Brand,
  options: LayoutOptions = {},
): Page {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const content = options.sea
    ? `<div class="shell sea-page"><main class="signin gate" id="main">${options.mark ? `<div class="gate-mark">${brandWordmark(brand)}</div>` : ''}<div class="gate-card card center pages">${body}</div></main></div>`
    : `<div class="shell"><div class="top-band" aria-hidden="true"></div>${header(brand)}<main class="main" id="main" tabindex="-1"><div class="narrow${options.wide ? ' wide' : ''} pages">${options.cards ? body : `<div class="card">${body}</div>`}</div></main></div>`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escape(title)} · ${escape(brand.name)}</title>
${brand.favicon ? `<link rel="icon" href="${escape(brand.favicon)}">` : `<link rel="icon" href="${FAVICON}" type="image/svg+xml">`}
${FONT_PRELOADS.map((href) => `<link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin>`).join('\n')}
<link rel="stylesheet" href="${STYLESHEET}">
${brand.stylesheet ? `<link rel="stylesheet" href="${escape(brand.stylesheet)}">\n` : ''}<style>${PAGE_CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${content}
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
  return { html, nonce };
}

/**
 * Shared by the pages' scripts: `send` POSTs JSON and shows a refusal in the
 * page's error line; `post` sends to Better Auth and follows its answer.
 */
export const CLIENT = `
const error = document.getElementById('error');
const oauthQuery = new URLSearchParams(location.search).has('sig') ? location.search.slice(1) : undefined;
async function send(url, body) {
  error.textContent = '';
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { error.textContent = data.message || data.detail || data.error_description || 'Something went wrong.'; return null; }
  return data;
}
async function post(path, body) {
  const data = await send('/api/auth' + path, { ...body, oauth_query: oauthQuery });
  if (!data) return;
  const next = data.url || data.redirect_uri || (data.redirect && data.location);
  location.assign(next || '/');
}
// Says why the browser refused a form, next to it, instead of only in a passing bubble.
document.addEventListener('invalid', (event) => {
  const label = document.querySelector('label[for="' + event.target.id + '"]');
  error.textContent = (label ? label.textContent + ': ' : '') + event.target.validationMessage;
}, true);
function onSubmit(id, handler) {
  const form = document.getElementById(id);
  form.addEventListener('submit', (event) => { event.preventDefault(); handler(form); });
}
`;

/** `named`: the deployment names its brand (`brandNamed`), drawn above the card. */
export function messagePage(title: string, message: string, brand: Brand, named: boolean): Page {
  return layout(
    title,
    `<h1>${escape(title)}</h1><p>${escape(message)}</p><a class="button" href="/">Back</a>`,
    '',
    brand,
    { sea: true, mark: named },
  );
}

export interface LegalView {
  brand: Brand;
  /** The central that sends the server's email, by name (D112). */
  centralName: string | null;
  serverName: string;
  publicUrl: string;
  /** Who to write to; null when no admin has an email to show. */
  contact: string | null;
  /** Who delivers email: a provider ID, `central`, or null for nobody. */
  mailVia: string | null;
}

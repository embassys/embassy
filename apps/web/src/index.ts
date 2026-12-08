/**
 * The web app at `/app` (D25), served as a lightweight Vite React SPA.
 * `src/generated/client.ts` holds the browser bundle (`CLIENT` + `ENTRY`); the
 * server serves a minimal HTML shell with brand metadata, CSP nonce, and fast
 * HTTP-level auth/setup/legacy redirects without server-side React rendering.
 */
import type { Brand, SignInInfo } from '@embassys/contracts';
import { FAVICON, FONT_PRELOADS, STYLESHEET } from '@embassys/design';
import { modernPath, parse, returnPath } from '../app/paths.ts';
import { CLIENT, ENTRY } from './generated/client.ts';

export { CLIENT, ENTRY };

/** What serving an `/app` request needs from the server, per request. */
export interface AppRequest {
  /** The nonce the page's module script carries, also named in its CSP. */
  nonce: string;
  /** The server's own handler for a same-origin read path, as the visitor. */
  api: (path: string, init: RequestInit) => Promise<Response>;
  /** Other servers this browser signs in to, by origin: the only others the page may call (D152). */
  servers?: readonly string[] | undefined;
  /** The one of them in use, or null for this server. */
  server?: string | null | undefined;
  /** The server's brand, when known. */
  brand?: Brand | undefined;
}

/**
 * The app's Content Security Policy with this page's script nonce and the
 * other servers this browser signs in to.
 */
export function appCsp(nonce: string, servers: readonly string[] = []): string {
  return (
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; ` +
    `font-src 'self'; connect-src ${["'self'", ...servers].join(' ')}; ` +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
}

/** A build of the app, as the server serves it. */
export interface WebApp {
  /** Serves an `/app` page (or redirects to sign-in/setup/canonical path). */
  render(request: Request, app: AppRequest): Promise<Response>;
  /** The browser's files by path, all under `/assets/app/`. */
  files: Record<string, string>;
}

const PHONE_RETURN = '/app/mobile/return';
const PUBLIC_PATHS = new Set([
  '/app/setup',
  '/app/login',
  '/app/recover',
  '/app/reset-password',
  '/app/consent',
  '/app/guest',
  '/app/share',
  '/app/connections/callback',
  '/app/servers/add',
  '/app/servers/connect',
  '/app/servers/return',
  '/app/privacy',
  '/app/terms',
]);

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function redirect(location: string, app: AppRequest): Response {
  return new Response(null, {
    status: 307,
    headers: {
      location,
      'content-security-policy': appCsp(app.nonce, app.servers),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

function nextOf(search: URLSearchParams): string {
  const raw = search.get('next');
  return raw && raw.startsWith('/app') && !raw.startsWith('/app//') ? raw : '/app/home';
}

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || pathname.startsWith('/app/invite/');
}

function isKnownPath(pathname: string): boolean {
  if (isPublicPath(pathname)) return true;
  if (pathname === '/app/home') return true;
  return parse(pathname).page !== 'home';
}

function shellHtml(
  app: AppRequest,
  brand: Partial<Brand> | undefined,
  serverName: string | undefined,
  entry: string,
  body = '',
  noscript = '',
): string {
  const title = brand?.name || serverName || 'Embassy';
  const favicon = brand?.favicon
    ? `<link rel="icon" href="${escapeHtml(brand.favicon)}">`
    : `<link rel="icon" href="${FAVICON}" type="image/svg+xml">`;
  const description = brand?.description
    ? `\n<meta name="description" content="${escapeHtml(brand.description)}">`
    : '';
  const extraCss = brand?.stylesheet
    ? `\n<link rel="stylesheet" href="${escapeHtml(brand.stylesheet)}">`
    : '';
  const preloads = FONT_PRELOADS.map(
    (href) => `<link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin>`,
  ).join('\n');
  const serversMeta = escapeHtml(
    JSON.stringify({ servers: [...(app.servers ?? [])], active: app.server ?? null }),
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">${description}
<meta name="embassy-servers" content="${serversMeta}">
<title>${escapeHtml(title)}</title>
${favicon}
${preloads ? `${preloads}\n` : ''}<link rel="stylesheet" href="${STYLESHEET}">${extraCss}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div id="root">${body}</div>${noscript ? `\n${noscript}` : ''}
<script type="module" src="${entry}" nonce="${app.nonce}"></script>
</body>
</html>`;
}

interface LegalInfo {
  server_name: string;
  public_url: string;
  contact: string | null;
  mail_via: string | null;
  central_name: string | null;
}

/** Static HTML for `/app/privacy` and `/app/terms` so non-JS readers and OAuth verification crawlers see the full policy. */
function legalHtml(doc: 'privacy' | 'terms', legal: LegalInfo): string {
  const name = escapeHtml(legal.server_name);
  const url = escapeHtml(legal.public_url);
  const contact = legal.contact
    ? `<a href="mailto:${escapeHtml(legal.contact)}">${escapeHtml(legal.contact)}</a>`
    : 'the person who invited you';
  if (doc === 'privacy') {
    const mailItem =
      legal.mail_via !== null
        ? `<li>Invites and password links are emailed through ${escapeHtml(
            legal.mail_via === 'central'
              ? `${legal.central_name ?? 'its'} central`
              : legal.mail_via,
          )}, which sees the address and the link in each message.</li>`
        : '';
    return `<div class="narrow legal"><article class="pane legal-doc"><h1>Privacy at ${name}</h1><p class="note">${url}</p><p>${name} is a private server run by ${contact} for the people they invite. It runs Embassy, open-source software that lets the AI agents you choose use the accounts you connect, with every use recorded. Embassys, the makers of Embassy, do not run this server and cannot see its data.</p><h2>What it keeps</h2><ul><li>Your account: your name, email address and a hash of your password, and your sign-in sessions with the browser and IP address they came from.</li><li>Accounts you connect, such as Google: the account&#8217;s ID and email address, and the tokens it gives this server, stored encrypted.</li><li>The agents you allow, and a log of each request they or you make: who asked, for what kind of data, when, and whether it worked. The log does not keep the data itself.</li></ul><h2>Google data</h2><p>If you connect a Google account, the server reads its data, such as your calendar, only when you or an agent you allowed asks, to answer that request, and passes the answer to whoever asked. It does not store that data, sell it or use it for anything else. ${name}&#8217;s use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p><h2>Who else sees it</h2><ul><li>The hosting provider this server runs on processes its requests and stores its database.</li><li>The agents you allow receive the answers to their requests.</li>${mailItem}</ul><h2>Your choices</h2><p>Disconnect an account at any time; the server deletes its tokens and asks the provider to revoke them. Delete your account, and everything about you, on your account page; it happens at once. Questions go to ${contact}.</p><p class="note"><a href="/terms">Terms</a> &#183; <a href="/app/home">${name}</a></p></article></div>`;
  }
  return `<div class="narrow legal"><article class="pane legal-doc"><h1>Terms of ${name}</h1><p class="note">${url}</p><p>${name} is a private server run by ${contact}. You can use it if they invited you.</p><ul><li>Connect only accounts that are yours, and allow only agents you trust with them. You are responsible for what you ask them to do.</li><li>The admin can change or stop the server and remove accounts at any time.</li><li>The server is provided as it is, without any warranty. The admin is not liable for lost data, missed events or what agents do with the access you give them.</li><li>How the server handles your data is in its <a href="/privacy">privacy policy</a>.</li></ul><p>Questions go to ${contact}.</p><p class="note"><a href="/privacy">Privacy</a> &#183; <a href="/app/home">${name}</a></p></article></div>`;
}

async function readJson<T>(
  app: AppRequest,
  path: string,
): Promise<{ status: number; data: T | null }> {
  const res = await app.api(path, { method: 'GET' });
  if (!res.ok) return { status: res.status, data: null };
  return { status: res.status, data: (await res.json().catch(() => null)) as T | null };
}

/** Creates a SPA `WebApp` serving `entry` and `files`. */
export function spaWebApp(entry: string, files: Record<string, string>): WebApp {
  return {
    files,
    async render(request, app) {
      const url = new URL(request.url);
      const clean = url.pathname.replace(/\/+$/, '') || '/app';
      const modern = modernPath(clean, url.search);
      if (modern) return redirect(modern, app);
      if (clean === '/app') return redirect('/app/home', app);
      if (clean === '/app/shared') return redirect('/app/people?side=theirs', app);
      if (clean === '/app/you-share') return redirect(`/app/people${url.search}`, app);
      if (!isKnownPath(clean)) return redirect('/app/home', app);

      let brand = app.brand;
      let serverName: string | undefined;
      let status = 200;
      let body = '';
      let noscript = '';

      if (clean === '/app/privacy' || clean === '/app/terms') {
        const legal = await readJson<LegalInfo>(app, '/app/api/legal');
        if (legal.data) {
          serverName = legal.data.server_name;
          body = legalHtml(clean === '/app/privacy' ? 'privacy' : 'terms', legal.data);
        }
      } else if (clean === '/app/setup' || clean === '/app/login') {
        const signIn = await readJson<SignInInfo>(app, '/app/api/sign-in');
        brand = brand ?? signIn.data?.brand;
        serverName = signIn.data?.server_name ?? undefined;
        if (clean === '/app/setup' && signIn.data && !signIn.data.setup) {
          return redirect('/app/login', app);
        }
        if (clean === '/app/login') {
          if (signIn.data?.setup) return redirect('/app/setup', app);
          if (!url.searchParams.has('sig') && url.searchParams.get('next') !== PHONE_RETURN) {
            const me = await app.api('/v1/me', { method: 'GET' });
            if (me.ok) return redirect(nextOf(url.searchParams), app);
          }
          noscript =
            '<noscript><p><a href="/privacy">Privacy</a> &#183; <a href="/terms">Terms</a></p></noscript>';
        }
      } else if (clean === '/app/consent') {
        const consent = await app.api(`/app/api/consent${url.search}`, { method: 'GET' });
        if (consent.status === 401) return redirect(`/app/login${url.search}`, app);
      } else if (clean.startsWith('/app/invite/')) {
        const token = clean.slice('/app/invite/'.length);
        const invite = await app.api(`/app/api/invites/${encodeURIComponent(token)}`, {
          method: 'GET',
        });
        if (invite.status === 404) status = 404;
      } else if (!isPublicPath(clean) && !app.server) {
        const me = await app.api('/v1/me', { method: 'GET' });
        if (me.status === 401) {
          return redirect(`/auth/login?return_to=${encodeURIComponent(returnPath(clean))}`, app);
        }
        if (clean === '/app/admin' || clean.startsWith('/app/admin/')) {
          const setup = await readJson<{ admin?: boolean; brand?: Brand; server_name?: string }>(
            app,
            '/app/api/setup',
          );
          brand = brand ?? setup.data?.brand;
          serverName = setup.data?.server_name;
          if (setup.data && !setup.data.admin) return redirect('/app/home', app);
        }
      }

      if (!brand && !serverName) {
        const signIn = await readJson<SignInInfo>(app, '/app/api/sign-in');
        brand = signIn.data?.brand;
        serverName = signIn.data?.server_name ?? undefined;
      }

      return new Response(shellHtml(app, brand, serverName, entry, body, noscript), {
        status,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': appCsp(app.nonce, app.servers),
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        },
      });
    },
  };
}

/** The server's own web app. */
export const web: WebApp = spaWebApp(ENTRY, CLIENT);

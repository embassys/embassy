/**
 * The web app at `/app` (D25), on TanStack Start (D40). `generated/` is
 * built from `start/` and `app/` by `pnpm --filter @embassys/web build`: Start's
 * request handler, which renders each page on the server with its data, and
 * the browser's files. The server renders `/app/*` with `web` and serves its
 * `files` under `/assets/app/`, unless the deployment passes its own build
 * (`webApp`, D69).
 */
import { CLIENT } from './generated/client.ts';
import handler from './generated/server.js';

export { CLIENT };

/** What a page's server render needs from the server, per request. */
export interface AppRequest {
  /** The nonce the page's inline scripts carry, also named in its CSP. */
  nonce: string;
  /** The server's own handler for a same-origin path, as the visitor. */
  api: (path: string, init: RequestInit) => Promise<Response>;
  /** Other servers this browser signs in to, by origin: the only others the page may call (D152). */
  servers?: readonly string[] | undefined;
  /** The one of them in use, or null for this server. */
  server?: string | null | undefined;
}

/**
 * The app's Content Security Policy with the design package's fonts, this
 * page's script nonce, and the other servers this browser signs in to.
 */
export function appCsp(nonce: string, servers: readonly string[] = []): string {
  return (
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; ` +
    `font-src 'self'; connect-src ${["'self'", ...servers].join(' ')}; ` +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
}

/** Start's request handler, the default export of a build's `server.js`. */
export interface StartHandler {
  fetch(request: Request, options?: { context?: Record<string, unknown> }): Promise<Response>;
}

/** A build of the app, as the server serves it. */
export interface WebApp {
  /** Renders an `/app` page, or answers one of its server functions. */
  render(request: Request, app: AppRequest): Promise<Response>;
  /** The browser's files by path, all under `/assets/app/`. */
  files: Record<string, string>;
  /**
   * Whether the build calls TanStack Start server functions
   * (`/app/_serverFn/*`); they are then same-origin only, as `/v1`. Off, that
   * path answers 404: the server's own build has none.
   */
  serverFunctions?: boolean | undefined;
}

/**
 * A build of the app from `buildWebApp`: its `server.js` handler and
 * `client.ts` files, and whether it calls server functions.
 */
export function webApp(
  handler: StartHandler,
  files: Record<string, string>,
  options: { serverFunctions?: boolean | undefined } = {},
): WebApp {
  return {
    render: (request, app) => render(handler, request, app),
    files,
    ...(options.serverFunctions ? { serverFunctions: true } : {}),
  };
}

/** The server's own build. */
export const web: WebApp = webApp(handler, CLIENT);

async function render(handler: StartHandler, request: Request, app: AppRequest): Promise<Response> {
  const response = await handler.fetch(request, { context: { ...app } });
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', appCsp(app.nonce, app.servers));
  headers.set('cache-control', 'no-store');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

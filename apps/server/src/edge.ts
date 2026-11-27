/**
 * The deployment's own limits (D61, D86): asked before any token or session
 * is checked, so a flood of made-up tokens costs no lookup (`edge` on `/mcp`
 * and `/v1`, `auth` on the paths that sign someone in), and again on `/v1`
 * once the caller is known, by route pattern (`v1`). Only a hash of a
 * credential is passed on.
 */
import { AUTH_BASE_PATH } from '@embassys/auth';
import { throttled, type ShouldThrottle } from '@embassys/core';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { rateLimitedResponse, traceId } from './api.ts';
import { tokenHash } from './hashing.ts';
import { phoneSession, type ResolvedClients } from './clients.ts';
import { MOBILE_RETURN } from './mobile-auth.ts';
import { signedInOf, type Env } from './principal.ts';

/**
 * Paths that sign someone in or start a sign-in, asked as `auth` (D86):
 * Better Auth, the phone app's sign-in and the web app's session and sign-out
 * (`/auth/*`), the sign-in page, which starts the provider's sign-in on a
 * signed-out visit and writes its state, and the provider's return to the
 * phone app.
 */
const SIGN_IN_PATHS = new RegExp(
  `^(${AUTH_BASE_PATH}|/auth)(/|$)|^/(app/)?login/?$|^${MOBILE_RETURN}/?$`,
);
/** Better Auth's session cookie, with the prefix it adds on https:// addresses. */
const SESSION_COOKIES = new Set([
  'better-auth.session_token',
  '__Secure-better-auth.session_token',
]);

/** The credential a request presents, unchecked: a bearer token, a phone session or the browser's session cookie. */
function presented(
  request: Request,
  cookies: boolean,
  clients: Pick<ResolvedClients, 'sessionHeaders'>,
): string | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const token = bearer ?? phoneSession(request.headers, clients);
  if (token) return token;
  if (!cookies) return null;
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && SESSION_COOKIES.has(part.slice(0, index).trim()))
      return part.slice(index + 1).trim() || null;
  }
  return null;
}

/** Asks the limiter at the edge: `edge` on every path it guards, `auth` on the sign-in paths only. */
export function edgeLimit(
  shouldThrottle: ShouldThrottle,
  kind: 'edge' | 'auth',
  clients: Pick<ResolvedClients, 'sessionHeaders'>,
): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    if (kind === 'auth' && !SIGN_IN_PATHS.test(c.req.path)) return next();
    const credential = presented(c.req.raw, kind === 'auth', clients);
    const seconds = await throttled(shouldThrottle, {
      kind,
      credential: credential ? await tokenHash(credential) : null,
    });
    if (seconds !== null) return rateLimitedResponse(seconds, traceId(c));
    await next();
  };
}

/** The `/v1` route pattern a request matched, such as `/v1/grants/:id`. */
function v1Route(c: Context): string {
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL' && r.path.startsWith('/v1/'));
  return route?.path ?? '/v1/*';
}

/** Asks the limiter on `/v1` once the caller is known, by route pattern (D61). */
export function v1Limit(shouldThrottle: ShouldThrottle): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    const seconds = await throttled(shouldThrottle, {
      kind: 'v1',
      method: c.req.method,
      route: v1Route(c),
      userId: signedInOf(c)?.userId ?? null,
    });
    if (seconds !== null) return rateLimitedResponse(seconds, traceId(c));
    await next();
  };
}

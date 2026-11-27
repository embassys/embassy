/**
 * Who a request comes from (D95), found once per request by `authenticate`
 * and read by every route as `c.get('principal')`:
 *
 * - `browser`: a person signed in to the web app (Better Auth's session cookie);
 * - `phone`: a person in the phone apps (`X-Envoy-Mobile-Session`, or the deployment's header, D112);
 * - `assistant`: an assistant on `/mcp`, by the access token `mcpAuth` checked;
 * - `peer`: another server or central, by the signature `federationSigned` checked.
 *
 * `requireUser()` and `requireAdmin()` guard a group of routes. A route the
 * group names as public, and an address nothing serves, pass through, so a
 * signed-out visitor still gets that route's own answer or a 404.
 */
import type { EmbassyAuth, SessionUser } from '@embassys/auth';
import type { Id, Role } from '@embassys/storage';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { apiError, unauthenticated } from './api.ts';
import type { Refusals } from './errors.ts';
import { phoneSession, type ResolvedClients } from './clients.ts';

/** A person, in the web app or a phone app. */
export interface SignedIn {
  kind: 'browser' | 'phone';
  userId: Id<'user'>;
  role: Role;
  name: string;
  email: string;
}

export type Principal =
  | SignedIn
  | { kind: 'assistant'; userId: Id<'user'>; role: null; clientId: string }
  | { kind: 'peer'; userId: null; role: null; tenant: string };

/** The Hono environment of the server's routes. */
export interface Env {
  Variables: {
    principal: Principal | null;
    traceId: string;
    /** How this route answers the core's refusals, when not by the server's table. */
    refusals?: Refusals;
    /** A signed call's body, as `federationSigned` checked it. */
    signedBody?: Uint8Array<ArrayBuffer>;
  };
}

/** The signed-in person, or null for anyone else. */
export function signedInOf(c: Context<Env>): SignedIn | null {
  const principal = c.get('principal');
  return principal?.kind === 'browser' || principal?.kind === 'phone' ? principal : null;
}

/** The signed-in person, on a route `requireUser` or `requireAdmin` guards. */
export function userOf(c: Context<Env>): SignedIn {
  const user = signedInOf(c);
  if (!user) throw new Error('userOf on a route that does not require a user');
  return user;
}

function signedIn(kind: SignedIn['kind'], user: SessionUser): SignedIn {
  return { kind, userId: user.id, role: user.role, name: user.name, email: user.email };
}

/**
 * Finds who the request comes from. A phone app's session is checked on
 * every path, and one that ended is refused outright; the
 * browser's session only on the paths that read it (`sessions`), so pages,
 * files and the protocol endpoints cost no session lookup.
 */
export function authenticate(
  auth: EmbassyAuth,
  sessions: RegExp,
  clients: Pick<ResolvedClients, 'sessionHeaders'>,
): MiddlewareHandler<Env> {
  return async (c, next) => {
    const token = phoneSession(c.req.raw.headers, clients);
    if (token !== undefined) {
      const user = await auth.sessions.phoneUser(token);
      if (!user) return apiError(c, 401, 'session_expired', 'Authentication failed');
      c.set('principal', signedIn('phone', user));
      return next();
    }
    let principal: Principal | null = null;
    if (sessions.test(c.req.path)) {
      const user = await auth.sessions.get(c.req.raw.headers);
      if (user) principal = signedIn('browser', user);
    }
    c.set('principal', principal);
    await next();
  };
}

/** The pattern of the route that answers this request, or null when only middleware matched. */
function handlerRoute(c: Context): string | null {
  return matchedRoutes(c).find((r) => r.method !== 'ALL')?.path ?? null;
}

/** Whether a guard lets this request through without a person: a public route, or nothing served. */
function passes(c: Context, open: ReadonlySet<string>): boolean {
  const route = handlerRoute(c);
  return route === null || open.has(route);
}

/** Refuses a route of the group to anyone but a signed-in person: the client API's 401. */
export function requireUser(options: { public?: string[] } = {}): MiddlewareHandler<Env> {
  const open = new Set(options.public ?? []);
  return async (c, next) => {
    if (!passes(c, open) && !signedInOf(c)) return unauthenticated(c);
    await next();
  };
}

const NONE: ReadonlySet<string> = new Set();

/** Refuses a route of the group to anyone but a signed-in admin. */
export function requireAdmin(): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (passes(c, NONE)) return next();
    const user = signedInOf(c);
    if (!user) return unauthenticated(c);
    if (user.role !== 'admin')
      return apiError(c, 403, 'admins_only', 'Ask an admin of this server.');
    await next();
  };
}

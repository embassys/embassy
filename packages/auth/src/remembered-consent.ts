/**
 * An assistant a person already allowed goes straight back to them (D125).
 *
 * Better Auth keeps one consent per person and OAuth client and, when a later
 * authorization asks for no more than it covers (scopes, the `/mcp` resource,
 * claims) and does not carry `prompt=consent`, answers with a code without
 * the consent page. `prompt=consent` always shows the page, as OpenID Connect
 * asks (Core 3.1.2.1): Claude sends it on every authorization, so Claude sees
 * the page each time it connects. Better Auth's consent knows nothing of the
 * redirect URI it was given for, nor of an assistant its owner disconnected.
 *
 * So, before every authorization (the browser's, and the ones Better Auth runs
 * itself after sign-in and after "Continue as"), a person signed in who allowed
 * this client is asked again when the redirect URI is not the one they allowed
 * it for (loopback redirects of an app on their own computer match on any port
 * and loopback host, RFC 8252 7.3), or they disconnected the assistant since:
 * `consent` is added to `prompt`. Otherwise Better Auth decides on its own
 * consent as usual. The first authorization of a client always shows the page,
 * as does one asking for more than was allowed. The redirect URI is recorded on
 * the consent when the person allows it on the page.
 */
import { idOf, type Id } from '@embassys/storage';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';

/** Loopback hosts a native app's redirect may name over plain http (RFC 8252 7.3). */
export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const AUTHORIZE_PATH = '/oauth2/authorize';
const CONSENT_PATH = '/oauth2/consent';

/**
 * Whether this person must see the page again for this assistant: they
 * disconnected it and have not allowed it again (D125), or their accounts are
 * locked and each sign-in is unlocked on the page (D201).
 */
export type AskAgain = (userId: Id<'user'>, clientId: string) => Promise<boolean>;

/**
 * Told once a person allowed an assistant on the consent page and a code went
 * back to it, before the browser follows it there (D239); `first` when this
 * allowed it for the first time, rather than again.
 */
export type AssistantAllowed = (
  userId: Id<'user'>,
  clientId: string,
  first: boolean,
) => Promise<void>;

interface ConsentRow {
  id: string;
  clientId: string;
  userId: string;
  redirectUri?: string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

/** Whether Better Auth made this consent now: it writes both times the same then, and moves `updatedAt` on each later one. */
function madeNow(consent: ConsentRow | null): boolean {
  if (!consent?.createdAt || !consent.updatedAt) return false;
  return new Date(consent.createdAt).getTime() === new Date(consent.updatedAt).getTime();
}

/**
 * Whether `requested` is the redirect URI the person allowed: the same, or, for
 * an app on their own computer, http on a loopback host with the same path
 * and query, whatever its port (RFC 8252 7.3: it picks a free one each time).
 */
export function sameRedirect(allowed: string | null | undefined, requested: string): boolean {
  if (!allowed) return false;
  if (allowed === requested) return true;
  try {
    const [a, b] = [new URL(allowed), new URL(requested)];
    const loopback = (url: URL) => url.protocol === 'http:' && LOOPBACK.has(url.hostname);
    return loopback(a) && loopback(b) && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

/** The request's own path, under Better Auth's base path, or '' for a call from code. */
function requestPath(request: Request | undefined): string {
  if (!request) return '';
  try {
    return new URL(request.url).pathname;
  } catch {
    return '';
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function rememberedConsentPlugin(
  askAgain?: AskAgain,
  allowed?: AssistantAllowed,
): BetterAuthPlugin {
  const again: AskAgain = askAgain ?? (async () => false);
  return {
    id: 'embassy-remembered-consent',
    schema: {
      oauthConsent: {
        fields: {
          // The redirect URI the person allowed the client for, at their last "Allow".
          redirectUri: { type: 'string', required: false },
        },
      },
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === AUTHORIZE_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            // The authorization Better Auth runs once the person allowed it on
            // the page: their decision stands.
            if (requestPath(ctx.request).endsWith(CONSENT_PATH) && ctx.body?.accept === true)
              return;
            // The browser's GET carries the request in the query, as do the
            // authorizations Better Auth runs itself; a form POST in the body.
            const params = (text(ctx.query?.client_id) ? ctx.query : ctx.body) as
              | Record<string, unknown>
              | undefined;
            const clientId = text(params?.client_id);
            const redirectUri = text(params?.redirect_uri);
            if (!params || !clientId || !redirectUri) return;
            const session = await getSessionFromCtx(ctx);
            // Not signed in: the sign-in page comes first, and this runs again after it.
            if (!session) return;
            const consent = await ctx.context.adapter.findOne<ConsentRow>({
              model: 'oauthConsent',
              where: [
                { field: 'clientId', value: clientId },
                { field: 'userId', value: session.user.id },
              ],
            });
            // Never allowed: Better Auth shows the page.
            if (!consent) return;
            const prompts = (text(params.prompt) ?? '').split(' ').filter(Boolean);
            // Asked for: Better Auth shows the page.
            if (prompts.includes('consent')) return;
            const remembered =
              sameRedirect(consent.redirectUri, redirectUri) &&
              !(await again(idOf('user', session.user.id), clientId));
            if (remembered) return;
            // Ask again; Better Auth reads the same object, so the change
            // reaches it. With prompt=none that is an invalid request, which
            // Better Auth answers at the redirect URI: no code without the page.
            params.prompt = [...prompts, 'consent'].join(' ');
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === CONSENT_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.body?.accept !== true) return;
            const returned = ctx.context.returned as { url?: unknown } | undefined;
            const url = text(returned?.url);
            const query = new URLSearchParams(text(ctx.body?.oauth_query) ?? '');
            const clientId = query.get('client_id');
            const redirectUri = query.get('redirect_uri');
            if (!url || !clientId || !redirectUri) return;
            // Only once a code went back to the client: the person allowed it.
            let back: URL;
            let target: URL;
            try {
              [back, target] = [new URL(url), new URL(redirectUri)];
            } catch {
              return;
            }
            if (back.origin + back.pathname !== target.origin + target.pathname) return;
            if (!back.searchParams.has('code')) return;
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            const where = [
              { field: 'clientId', value: clientId },
              { field: 'userId', value: session.user.id },
            ];
            const first = madeNow(
              await ctx.context.adapter.findOne<ConsentRow>({ model: 'oauthConsent', where }),
            );
            await ctx.context.adapter.update({
              model: 'oauthConsent',
              where,
              update: { redirectUri },
            });
            await allowed?.(idOf('user', session.user.id), clientId, first);
          }),
        },
      ],
    },
  };
}

/**
 * What the server uses of sign-in (D118): Better Auth stays inside this
 * package, behind three small interfaces, `Accounts` (`./users.ts`),
 * `Sessions` and `McpTokenVerifier` (`./mcp-token.ts`), and its own
 * endpoints, served by `handler`. Nothing outside names Better Auth's API, its
 * models or its context.
 */
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from '@better-auth/oauth-provider';
import type { Id, Role } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import {
  appleNative,
  signInWithApple,
  type AppleSignInResult,
  type AppleTokenSignIn,
} from './apple-native.ts';
import {
  AUTH_BASE_PATH,
  betterAuthFor,
  inferJwkAlg,
  issuer,
  SIGNING_KEY_GRACE_SECONDS,
  SIGNING_KEY_SECONDS,
  type AuthOptions,
  type BetterAuthInstance,
  type StoredJwk,
} from './auth.ts';
import { firstSignInLink, hasSignIn } from './first-sign-in.ts';
import { createMcpAuth, type McpAuthOptions, type McpTokenVerifier } from './mcp-token.ts';
import {
  createMobileSession,
  endSession,
  holdValue,
  mobileSessionUser,
  peekValue,
  takeValue,
} from './mobile.ts';
import { OIDC_PROVIDER_ID } from './oidc.ts';
import { accountsOf, type Accounts } from './users.ts';

/** The person a session is for. */
export interface SessionUser {
  id: Id<'user'>;
  name: string;
  email: string;
  role: Role;
}

/** Browser and phone sessions, and the short-lived values sign-in steps hand on. */
export interface Sessions {
  /** The browser session these request headers carry, or null. */
  get(headers: Headers): Promise<SessionUser | null>;
  /** Ends the browser session these headers carry: Better Auth's answer, with its cookies. */
  signOut(headers: Headers): Promise<Response>;
  /**
   * Starts a sign-in with a provider, the admin's OpenID Connect provider
   * unless `provider` names Google or Apple (D190), as the page's own button
   * does: Better Auth's answer, with the provider's address in its body
   * (`url`) and the state cookie.
   */
  startProviderSignIn(
    headers: Headers,
    input: {
      provider?: string | undefined;
      callbackURL: string;
      errorCallbackURL: string;
      hints: Record<string, string>;
      /** An assistant's signed authorization request, carried through sign-in to consent. */
      oauthQuery?: string | undefined;
    },
  ): Promise<Response>;
  /**
   * An assistant's authorization request started again, from the signed
   * request its consent page carries (`oauthQuery`, without the signature
   * Better Auth added): where Better Auth sends a browser with no session,
   * the sign-in page with the request freshly signed. Null when the request
   * does not lead there, such as a client no longer registered.
   */
  restartAuthorization(oauthQuery: string): Promise<string | null>;
  /** A new phone session for `userId`; its token is what the app sends back. */
  createPhone(userId: Id<'user'>, userAgent: string): Promise<string>;
  /**
   * Signs in with what an app's own Sign in with Apple gave it (D250): the
   * person, made or joined as the web sign-in does, or the refusal. Makes no
   * session: the route makes the phone's.
   */
  signInWithApple(input: AppleTokenSignIn): Promise<AppleSignInResult>;
  /** A short session for another server's web app (D152), sent as a phone's is. */
  createWeb(userId: Id<'user'>, userAgent: string): Promise<string>;
  /** The person a phone session belongs to while it lasts; each use keeps it 30 more days. */
  phoneUser(token: string): Promise<SessionUser | null>;
  /** Ends a phone session, so its token stops working. */
  end(token: string): Promise<void>;
  /** Keeps `value` under `identifier` for `seconds`, for one later step to take. */
  hold(identifier: string, value: unknown, seconds: number): Promise<void>;
  /** What `identifier` holds while it lasts, leaving it in place. */
  peek<T>(identifier: string): Promise<T | null>;
  /** What `identifier` holds, once: only the first caller gets it. */
  take<T>(identifier: string): Promise<T | null>;
  /**
   * Whether the account signs in for itself: anyone but a guest (a person a
   * hook added) with no password or provider sign-in yet.
   */
  hasSignIn(userId: Id<'user'>): Promise<boolean>;
  /**
   * A link that signs in as `userId` and opens `returnTo` (a page of the app),
   * or null unless the account is a guest with no sign-in of its own (D72).
   */
  firstSignInLink(userId: Id<'user'>, returnTo: string): Promise<string | null>;
}

/** A registered OAuth client as the consent page shows it. */
export interface ClientInfo {
  client_name?: string;
  client_uri?: string;
}

/** Sign-in for the server's people and its OAuth server for assistants. */
export interface EmbassyAuth {
  /** Better Auth's own endpoints, under `AUTH_BASE_PATH`, and `/mcp`'s RFC 9728 metadata. */
  handler(request: Request): Promise<Response>;
  /** RFC 8414 authorization server metadata for the issuer. */
  serverMetadata(request: Request): Promise<Response>;
  /** OpenID Connect discovery for the issuer. */
  openIdMetadata(request: Request): Promise<Response>;
  /** Settles once Better Auth's start-up writes are done. */
  ready(): Promise<void>;
  readonly accounts: Accounts;
  readonly sessions: Sessions;
  /** A registered client as the consent page shows it, or null when none is. */
  client(clientId: string, headers: Headers): Promise<ClientInfo | null>;
  /** The check of assistants' access tokens for `/mcp`, at `publicUrl`. */
  mcpVerifier(publicUrl: string, options?: McpAuthOptions): McpTokenVerifier;
}

/**
 * A client's address as the consent page may show it (D287). An assistant
 * named by its metadata document (D132) may give any `client_uri` there, so
 * one on another origin than the document is replaced by the document's own
 * origin, which the server fetched it from. A registered client's is its own.
 */
export function shownClientUri(
  clientId: string,
  clientUri: string | undefined,
): string | undefined {
  if (!URL.canParse(clientId) || new URL(clientId).protocol !== 'https:') return clientUri;
  const origin = new URL(clientId).origin;
  return clientUri && URL.canParse(clientUri) && new URL(clientUri).origin === origin
    ? clientUri
    : origin;
}

function sessionUser(user: {
  id: string;
  name: string;
  email: string;
  role?: string | null;
}): SessionUser {
  return {
    // From the session the database keeps.
    id: idOf('user', user.id),
    name: user.name,
    email: user.email,
    role: user.role === 'admin' ? 'admin' : 'member',
  };
}

/**
 * The parameters Better Auth's OAuth provider adds when it signs an
 * authorization request for the sign-in and consent pages (`signParams`):
 * the signature, its expiry and time, the post-login mark and the list of
 * the names it signed.
 */
const SIGNING_PARAMS = ['sig', 'exp', 'ba_iat', 'ba_pl', 'ba_param'];

/**
 * The signed authorization request in a sign-in or consent page's query, as
 * Better Auth's own client takes it (`buildSignedOAuthQuery`): `sig`, the
 * list of signed names (`ba_param`) and the parameters it names, so a page's
 * own parameters beside it (`signed_out`, `next`) leave the signature intact.
 * Undefined when the query has no signed request.
 */
export function signedOAuthQuery(search: string): string | undefined {
  const params = new URLSearchParams(search);
  if (!params.has('sig')) return undefined;
  const names = new Set(params.getAll('ba_param'));
  if (!names.size) return undefined;
  const signed = new URLSearchParams();
  for (const [key, value] of params)
    if (key === 'sig' || key === 'ba_param' || names.has(key)) signed.append(key, value);
  return signed.toString();
}

/** Sign-in for the server, over the server's storage. */
export function createAuth(options: AuthOptions): EmbassyAuth {
  const apple = appleNative(options.social?.apple, options.appleFetch);
  const auth: BetterAuthInstance = betterAuthFor(options, apple);
  const serverMetadata = oauthProviderAuthServerMetadata(auth);
  const openIdMetadata = oauthProviderOpenIdConfigMetadata(auth);
  const jwksPath = `${AUTH_BASE_PATH}/jwks`;

  /**
   * Public JWKS when an external `tokenSigner` is configured: merges the
   * signer's active/grace keys with any still-in-grace database keys so tokens
   * issued before switching to KMS verify until they expire.
   */
  async function externalJwks(fetchOptions?: {
    refresh?: boolean;
  }): Promise<{ keys: JsonWebKey[] }> {
    const signer = options.tokenSigner!;
    const managed = await signer.keys(fetchOptions);
    const seen = new Set<string>();
    const keys: JsonWebKey[] = [];
    for (const key of managed) {
      if (seen.has(key.id)) continue;
      seen.add(key.id);
      keys.push({ ...key.publicKey, kid: key.id, alg: key.alg, use: 'sig' } as JsonWebKey);
    }
    const ctx = await auth.$context;
    const adapter = ctx.adapter as {
      findMany<T>(input: { model: string }): Promise<T[]>;
    };
    const stored = await adapter.findMany<StoredJwk>({ model: 'jwks' });
    const now = Date.now();
    const graceMs = SIGNING_KEY_GRACE_SECONDS * 1000;
    for (const row of stored) {
      if (seen.has(row.id)) continue;
      const expiresAt = row.expiresAt
        ? new Date(row.expiresAt).getTime()
        : new Date(row.createdAt).getTime() + SIGNING_KEY_SECONDS * 1000;
      if (expiresAt + graceMs <= now) continue;
      const inferred = inferJwkAlg(row);
      try {
        const pub = JSON.parse(row.publicKey) as Record<string, unknown>;
        seen.add(row.id);
        keys.push({
          alg: inferred.alg,
          ...(inferred.crv ? { crv: inferred.crv } : {}),
          ...pub,
          kid: row.id,
        } as JsonWebKey);
      } catch {
        // Skip corrupt rows.
      }
    }
    return { keys };
  }

  return {
    handler: async (request) => {
      if (options.tokenSigner && request.method === 'GET') {
        const pathname = new URL(request.url).pathname;
        if (pathname === jwksPath) {
          return Response.json(await externalJwks(), {
            headers: { 'cache-control': 'public, max-age=300' },
          });
        }
      }
      return auth.handler(request);
    },
    serverMetadata: (request) => serverMetadata(request),
    openIdMetadata: (request) => openIdMetadata(request),
    ready: async () => {
      await auth.$context;
    },
    accounts: accountsOf({
      auth,
      store: options.storage.accounts,
      isReserved: options.isReserved ?? (async () => false),
      apple,
    }),
    sessions: {
      async get(headers) {
        const session = await auth.api.getSession({ headers });
        return session
          ? sessionUser(session.user as typeof session.user & { role?: string })
          : null;
      },
      signOut: (headers) => auth.api.signOut({ headers, asResponse: true }),
      startProviderSignIn: (headers, input) =>
        auth.api.signInSocial({
          body: {
            provider: input.provider ?? OIDC_PROVIDER_ID,
            callbackURL: input.callbackURL,
            errorCallbackURL: input.errorCallbackURL,
            disableRedirect: true,
            // The hints (`screen_hint`, `max_age`) are OpenID Connect's; Google
            // and Apple take neither, and may refuse what they don't know.
            additionalParams:
              (input.provider ?? OIDC_PROVIDER_ID) === OIDC_PROVIDER_ID ? input.hints : {},
            // Read by the OAuth provider plugin, which resumes the authorization after sign-in.
            ...(input.oauthQuery ? { oauth_query: input.oauthQuery } : {}),
          },
          headers,
          asResponse: true,
        }),
      async restartAuthorization(oauthQuery) {
        const query = new URLSearchParams(oauthQuery);
        for (const name of SIGNING_PARAMS) query.delete(name);
        if (!query.get('client_id')) return null;
        // Asked as a page asks, with no session: Better Auth answers where it would send the browser.
        const answer = await auth
          .handler(
            new Request(`${issuer(options.publicUrl)}/oauth2/authorize?${query}`, {
              headers: { accept: 'application/json' },
            }),
          )
          .catch(() => null);
        const body = answer?.ok
          ? ((await answer.json().catch(() => null)) as { url?: unknown } | null)
          : null;
        const url = typeof body?.url === 'string' ? body.url : null;
        // Only a page with a signed request: never the assistant's own address with an error.
        return url && new URLSearchParams(url.split('?')[1] ?? '').has('sig') ? url : null;
      },
      createPhone: (userId, userAgent) => createMobileSession(auth, userId, userAgent),
      signInWithApple: (input) => signInWithApple(auth, apple, input),
      createWeb: (userId, userAgent) => createMobileSession(auth, userId, userAgent, true),
      async phoneUser(token) {
        const user = await mobileSessionUser(auth, token);
        return user ? sessionUser(user as typeof user & { role?: string }) : null;
      },
      end: (token) => endSession(auth, token),
      hold: (identifier, value, seconds) => holdValue(auth, identifier, value, seconds),
      peek: (identifier) => peekValue(auth, identifier),
      take: (identifier) => takeValue(auth, identifier),
      hasSignIn: (userId) => hasSignIn(auth, userId),
      firstSignInLink: (userId, returnTo) => firstSignInLink(auth, userId, returnTo),
    },
    client: async (clientId, headers) => {
      const client = (await auth.api
        .getOAuthClientPublic({ query: { client_id: clientId }, headers })
        .catch(() => null)) as ClientInfo | null;
      return client && { ...client, client_uri: shownClientUri(clientId, client.client_uri) };
    },
    mcpVerifier: (publicUrl, mcpOptions) =>
      createMcpAuth(
        auth,
        publicUrl,
        mcpOptions,
        options.tokenSigner ? () => externalJwks({ refresh: true }) : undefined,
      ),
  };
}

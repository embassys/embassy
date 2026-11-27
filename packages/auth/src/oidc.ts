/**
 * Sign-in with an OpenID Connect provider the admin chooses (D62), such as
 * WorkOS AuthKit, Okta, Entra ID, Keycloak or Authentik, through Better
 * Auth's generic OAuth plugin.
 *
 * The provider is found from its issuer's discovery document. Every sign-in
 * uses the authorization code flow with PKCE (S256), Better Auth's `state`
 * (kept in the database and bound to the browser by a signed cookie) and a
 * `nonce`; the ID token is verified against the issuer's JWKS for its
 * signature, issuer, audience, expiry and nonce before anything in it is
 * read. The person is known by the token's `sub`; their address counts only
 * when the provider says it verified it (`email_verified`).
 */
import type { Role } from '@embassys/storage';
import { genericOAuth } from 'better-auth/plugins';
import { decodeJwt } from 'jose';

/** Better Auth's id for the provider: its callback is `/api/auth/callback/oidc`. */
export const OIDC_PROVIDER_ID = 'oidc';
/** Asked for when the admin names no scopes; `openid` and `email` are always asked for. */
export const DEFAULT_OIDC_SCOPES = ['openid', 'email', 'profile'];
const DISCOVERY_PATH = '/.well-known/openid-configuration';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Who may make an account by signing in with the provider: `invite` (the
 * default) only someone with an account already, or a pending invite for the
 * same verified address; `open` anyone whose address the provider verified.
 */
export type OidcSignUp = 'invite' | 'open';

/** The provider as the admin saved it. */
export interface OidcSettings {
  /** Exactly as the provider's discovery document gives it. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** The button says "Continue with {label}". */
  label: string;
  scopes: string[];
  signUp: OidcSignUp;
}

/** The parts of an OpenID Provider's discovery document Embassy uses. */
export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  id_token_signing_alg_values_supported: string[];
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
  response_types_supported?: string[];
}

/**
 * A provider's own sign-in, given by the deployment in place of OpenID
 * Connect's token endpoint and ID token (D81), such as WorkOS AuthKit's User
 * Management API, whose sign-in has a session the deployment can end at
 * sign-out. The browser still goes through Better Auth's authorization code
 * flow, with its `state` and PKCE.
 */
export interface ProviderSignIn {
  /**
   * Where the browser goes to sign in, with any parameters of the provider's
   * own; Better Auth adds `client_id`, `redirect_uri`, `response_type`,
   * `state`, the PKCE challenge, `scope`, `nonce` and the page's hints.
   */
  authorizationUrl: string;
  /**
   * Exchanges the code the provider sent back, server to server with the
   * saved client ID and secret, for the person; null (or a throw) refuses the
   * sign-in. Only what it answers is trusted, so it must come from the
   * provider itself, never from the browser.
   */
  exchange(input: {
    code: string;
    codeVerifier: string | undefined;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  }): Promise<ProviderPerson | null>;
}

/** The person a provider's own sign-in found (D81). */
export interface ProviderPerson {
  /** The provider's ID for them, as an ID token's `sub` would be. */
  subject: string;
  email: string;
  /** Whether the provider verified the address, as `email_verified`. */
  emailVerified: boolean;
  name?: string | null | undefined;
  /** Kept as the sign-in's tokens, for the `providerSignOut` hook (D80). */
  accessToken?: string | null | undefined;
  refreshToken?: string | null | undefined;
  idToken?: string | null | undefined;
}

/** What Better Auth's OIDC sign-in needs, built once per settings. */
export type OidcOptions = {
  settings: OidcSettings;
  /** For the userinfo endpoint, when the ID token has no address. */
  fetch: Fetch;
  /**
   * Takes the pending invite for this address, so signing in makes the
   * invited account with the invite's role; null when there is none.
   */
  takeInvite: (email: string) => Promise<{ role: Role } | null>;
} & (
  | {
      /** The document found at start-up, so its endpoints are not fetched twice. */
      discovery: OidcDiscovery;
      signIn?: undefined;
    }
  | {
      /** The deployment's own sign-in with the provider (D81), with no discovery. */
      signIn: ProviderSignIn;
      discovery?: undefined;
    }
);

/** An address a browser may be sent to and a server fetch: HTTPS, or HTTP on localhost only. */
function safeUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const local = LOCAL_HOSTS.has(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

/** Where an issuer's discovery document is (OpenID Connect Discovery 1.0, section 4). */
export function discoveryUrl(issuer: string): string {
  return `${issuer.replace(/\/+$/, '')}${DISCOVERY_PATH}`;
}

/** Same issuer, give or take the one trailing slash people leave out or add. */
function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, '') === b.replace(/\/$/, '');
}

/**
 * Fetches and checks the issuer's discovery document and its keys. Answers
 * the document, with the issuer exactly as the provider writes it, or a
 * sentence for the admin saying what is wrong.
 */
export async function discoverOidc(
  issuer: string,
  fetch: Fetch,
  timeoutMs = 5000,
): Promise<{ discovery: OidcDiscovery } | { problem: string }> {
  const typed = safeUrl(issuer.trim());
  if (!typed || typed.search)
    return {
      problem:
        'The issuer must be an https:// address without a query, such as https://auth.example.com.',
    };
  const get = async (url: string) => {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const where = discoveryUrl(typed.href);
  let found: Record<string, unknown>;
  try {
    found = await get(where);
  } catch (failure) {
    return {
      problem: `No discovery document answered at ${where} (${failure instanceof Error ? failure.message : 'failed'}). Check the issuer address.`,
    };
  }
  if (typeof found.issuer !== 'string' || !sameIssuer(found.issuer, typed.href))
    return {
      problem: `The discovery document names another issuer (${String(found.issuer)}). Paste that one if it is your provider.`,
    };
  for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const)
    if (!safeUrl(found[key])) return { problem: `The discovery document has no https:// ${key}.` };
  if (found.userinfo_endpoint !== undefined && !safeUrl(found.userinfo_endpoint))
    return { problem: 'The discovery document’s userinfo_endpoint is not an https:// address.' };
  const algs = found.id_token_signing_alg_values_supported;
  if (!Array.isArray(algs) || algs.length === 0 || algs.some((alg) => typeof alg !== 'string'))
    return { problem: 'The provider names no ID token signing algorithms, so it is not OpenID.' };
  if (algs.every((alg) => alg === 'none')) return { problem: 'The provider signs no ID tokens.' };
  const list = (key: string) =>
    Array.isArray(found[key]) ? (found[key] as unknown[]).map(String) : undefined;
  const challenges = list('code_challenge_methods_supported');
  if (challenges && !challenges.includes('S256'))
    return { problem: 'The provider does not support PKCE with S256, which Embassy requires.' };
  const responses = list('response_types_supported');
  if (responses && !responses.includes('code'))
    return { problem: 'The provider does not offer the authorization code flow.' };
  const methods = list('token_endpoint_auth_methods_supported');
  if (
    methods &&
    !methods.includes('client_secret_basic') &&
    !methods.includes('client_secret_post')
  )
    return { problem: 'The provider does not accept a client secret at its token endpoint.' };
  try {
    const keys = (await get(found.jwks_uri as string)).keys;
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('no keys');
  } catch {
    return { problem: 'The provider’s signing keys (jwks_uri) could not be read.' };
  }
  return {
    discovery: {
      issuer: found.issuer,
      authorization_endpoint: found.authorization_endpoint as string,
      token_endpoint: found.token_endpoint as string,
      jwks_uri: found.jwks_uri as string,
      ...(found.userinfo_endpoint ? { userinfo_endpoint: found.userinfo_endpoint as string } : {}),
      id_token_signing_alg_values_supported: algs as string[],
      ...(methods ? { token_endpoint_auth_methods_supported: methods } : {}),
      ...(challenges ? { code_challenge_methods_supported: challenges } : {}),
      ...(responses ? { response_types_supported: responses } : {}),
    },
  };
}

/** The scopes asked for: the admin's, always with `openid` and `email`. */
export function oidcScopes(scopes: string[]): string[] {
  const chosen = scopes.length ? scopes : DEFAULT_OIDC_SCOPES;
  return [...new Set(['openid', 'email', ...chosen])];
}

/** Only `true` (or the string some providers send) counts as verified. */
function verified(value: unknown): boolean {
  return value === true || value === 'true';
}

/** The person's name from standard claims, or nothing. */
function nameOf(claims: Record<string, unknown>): string | undefined {
  if (typeof claims.name === 'string' && claims.name.trim()) return claims.name.trim().slice(0, 80);
  const parts = [claims.given_name, claims.family_name].filter(
    (part): part is string => typeof part === 'string' && part.trim() !== '',
  );
  return parts.length ? parts.join(' ').slice(0, 80) : undefined;
}

/**
 * The person from the ID token, which Better Auth verified against the
 * issuer's keys and the nonce before calling this. When the token carries no
 * address, the userinfo endpoint is asked, and its `sub` must be the token's
 * (OpenID Connect Core 1.0, section 5.3.2). When it carries an address but
 * not whether the provider verified it, as some providers leave
 * `email_verified` to userinfo, userinfo is asked for that alone, and only
 * counts for the same subject and the same address. Nothing without an ID
 * token.
 */
export async function oidcProfile(
  tokens: { idToken?: string | undefined; accessToken?: string | undefined },
  userinfo: string | undefined,
  fetch: Fetch,
) {
  if (!tokens.idToken) return null;
  const claims = decodeJwt(tokens.idToken) as Record<string, unknown>;
  if (typeof claims.sub !== 'string' || !claims.sub) return null;
  const ask = async () => {
    if (!userinfo || !tokens.accessToken) return null;
    const response = await fetch(userinfo, {
      headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const info = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return info && info.sub === claims.sub ? info : null;
  };
  let source = claims;
  if (typeof claims.email !== 'string') {
    const info = await ask();
    if (!info) return null;
    source = info;
  } else if (claims.email_verified === undefined) {
    const info = await ask();
    const same = (value: unknown) =>
      typeof value === 'string' &&
      value.trim().toLowerCase() === (claims.email as string).trim().toLowerCase();
    if (info && same(info.email)) source = { ...claims, email_verified: info.email_verified };
  }
  const email = typeof source.email === 'string' ? source.email.trim().toLowerCase() : '';
  if (!email) return null;
  return {
    id: claims.sub,
    sub: claims.sub,
    email,
    emailVerified: verified(source.email_verified),
    name: nameOf(source) ?? nameOf(claims) ?? email.split('@')[0]!,
    // The person chooses their own picture here; a provider's address is not kept.
    image: undefined,
  };
}

/** Better Auth's generic OAuth plugin, set up for the admin's provider. */
export function oidcPlugin(options: OidcOptions) {
  const { settings, discovery } = options;
  if (!discovery) return providerSignInPlugin(settings, options.signIn);
  const methods = discovery.token_endpoint_auth_methods_supported;
  return genericOAuth({
    config: [
      {
        providerId: OIDC_PROVIDER_ID,
        name: settings.label,
        discoveryUrl: discoveryUrl(discovery.issuer),
        // Never fall back to reading an unverified token if discovery breaks.
        requireIdTokenVerification: true,
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        // OpenID's default method is HTTP Basic; POST only for a provider that asks for it.
        authentication: !methods || methods.includes('client_secret_basic') ? 'basic' : 'post',
        scopes: oidcScopes(settings.scopes),
        pkce: true,
        // The server's own hook decides who gets an account (`createAuth`).
        disableSignUp: false,
        // The address and name stay the person's own after the first sign-in.
        overrideUserInfo: false,
        // Signing out here ends this server's session only.
        disableProviderLogout: true,
        getUserInfo: (tokens) => oidcProfile(tokens, discovery.userinfo_endpoint, options.fetch),
        mapProfileToUser: () => ({ image: undefined }),
      },
    ],
  });
}

/** The person a provider's own sign-in found, as the token response carries it to `getUserInfo`. */
const PERSON = 'embassy_person';

/**
 * Better Auth's generic OAuth plugin with the deployment's own exchange
 * (D81): the same flow, state and PKCE as an OpenID Connect sign-in, and the
 * same rules for who gets in, but the person comes from `exchange` rather
 * than a verified ID token.
 */
function providerSignInPlugin(settings: OidcSettings, signIn: ProviderSignIn) {
  return genericOAuth({
    config: [
      {
        providerId: OIDC_PROVIDER_ID,
        name: settings.label,
        authorizationUrl: signIn.authorizationUrl,
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        scopes: oidcScopes(settings.scopes),
        pkce: true,
        disableSignUp: false,
        overrideUserInfo: false,
        disableProviderLogout: true,
        getToken: async ({ code, codeVerifier, redirectURI }) => {
          const person = await signIn
            .exchange({
              code,
              codeVerifier,
              redirectUri: redirectURI,
              clientId: settings.clientId,
              clientSecret: settings.clientSecret,
            })
            .catch((failure: unknown) => {
              console.error(
                'provider sign-in exchange failed',
                failure instanceof Error ? failure.message : '',
              );
              return null;
            });
          return {
            accessToken: person?.accessToken ?? undefined,
            refreshToken: person?.refreshToken ?? undefined,
            idToken: person?.idToken ?? undefined,
            raw: { [PERSON]: person },
          };
        },
        getUserInfo: async (tokens) => {
          const person = tokens.raw?.[PERSON] as ProviderPerson | null | undefined;
          const email = person?.email.trim().toLowerCase();
          if (!person?.subject || !email) return null;
          return {
            id: person.subject,
            sub: person.subject,
            email,
            emailVerified: person.emailVerified === true,
            name: person.name?.trim().slice(0, 80) || email.split('@')[0]!,
            image: undefined,
          };
        },
        accountSubject: ({ profile }) => profile.sub as string,
        mapProfileToUser: () => ({ image: undefined }),
      },
    ],
  });
}

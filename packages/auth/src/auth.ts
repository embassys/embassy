/**
 * Sign-in for the server's people, and its own OAuth 2.1 authorization server
 * for MCP clients (Claude, ChatGPT and others), built on Better Auth.
 *
 * People sign in with an email address and a password, unless the admin
 * turned passwords off. Accounts are made by the server itself, at setup and
 * when someone accepts an invite (`./users.ts`), and, when the admin lets
 * anyone join by email, by signing up with a code or with a password whose
 * address is then confirmed with a code (`./email-sign-in.ts`, D191). A
 * sign-in link by email, when the admin turns those on, only signs in to an
 * account that already exists. Sign-in with the admin's OpenID Connect
 * provider (`./oidc.ts`, D62), with Google or with Apple (`./social.ts`, D190)
 * also makes the account of someone invited, or of anyone whose address the
 * provider verified when the admin opened sign-up there.
 *
 * MCP clients register themselves either way the MCP spec allows: a Client ID
 * Metadata Document (CIMD, preferred by current clients) or Dynamic Client
 * Registration (DCR, still used by some). Access tokens are JWTs bound to the
 * `/mcp` resource.
 */
import { mcp } from '@better-auth/mcp';
import { agentKeyTokens, type IssueAgentKey } from './agent-key.ts';
import {
  afterPasswordChange,
  endAssistantGrants,
  type PasswordChanged,
} from './assistant-grants.ts';
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import { AGENT_KEY_IDLE_DAYS, idOf, type Cache, type Role, type Storage } from '@embassys/storage';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { appleNative, type AppleNative } from './apple-native.ts';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { jwt, magicLink } from 'better-auth/plugins';
import {
  assistantDiscoveryPlugin,
  DEFAULT_TRUSTED_ASSISTANTS,
  withProvisionalRows,
} from './assistant-discovery.ts';
import {
  checksEmailCode,
  chosenPassword,
  emailCodePlugin,
  emailPathRefusal,
  type BeforeSignUp,
  type CheckPassword,
  type EmailSignIn,
  type SignUpMethod,
  normalizeEmailCode,
} from './email-sign-in.ts';
import { firstSignInPlugin } from './first-sign-in.ts';
import { RECENT_SIGN_IN_SECONDS, secondStepPlugins, secondStepRefusal } from './second-step.ts';
import { STAND_IN_DOMAIN, usernameFor } from './names.ts';
import { OIDC_PROVIDER_ID, oidcPlugin, type OidcOptions, type OidcSignUp } from './oidc.ts';
import {
  APPLE_ORIGIN,
  SOCIAL_LABELS,
  SOCIAL_PROVIDERS,
  socialProvidersFor,
  type SocialOptions,
} from './social.ts';
import {
  LOOPBACK,
  rememberedConsentPlugin,
  type AskAgain,
  type AssistantAllowed,
} from './remembered-consent.ts';

export const AUTH_BASE_PATH = '/api/auth';

/**
 * Whether a registration names no application type, is a public client, and
 * every redirect URI is http on a loopback host: a native app on the
 * person's own computer.
 */
export function nativeByRedirects(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const { application_type, token_endpoint_auth_method, redirect_uris } = body as Record<
    string,
    unknown
  >;
  if (application_type !== undefined || token_endpoint_auth_method !== 'none') return false;
  if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) return false;
  return redirect_uris.every((uri) => {
    if (typeof uri !== 'string') return false;
    try {
      const url = new URL(uri);
      return url.protocol === 'http:' && LOOPBACK.has(url.hostname);
    } catch {
      return false;
    }
  });
}

export const LOGIN_PATH = '/app/login';
export const CONSENT_PATH = '/app/consent';
export const MCP_PATH = '/mcp';
/** The page a password reset link lands on. */
export const RESET_PASSWORD_PATH = '/app/reset-password';
export const MIN_PASSWORD_LENGTH = 10;
/** How long an emailed sign-in link works, in seconds. */
export const MAGIC_LINK_SECONDS = 10 * 60;

/** Better Auth's endpoints that take or set a password, refused while passwords are off. */
const PASSWORD_PATHS = new Set([
  '/sign-in/email',
  '/sign-up/email',
  '/change-password',
  '/set-password',
  '/reset-password',
  '/request-password-reset',
  '/email-otp/request-password-reset',
  '/email-otp/reset-password',
]);

/** A refusal Better Auth's OAuth callback carries to the page as `?error=<code>`. */
function refuse(code: string, message: string): never {
  throw new APIError('FORBIDDEN', { code, message });
}

/** Why a person may not sign in yet, in Envoy's codes and words (D146); null when they may. */
export function approvalRefusal(
  approval: string | null | undefined,
): { code: string; message: string } | null {
  if (approval === 'pending')
    return {
      code: 'account_pending_approval',
      message: 'Your account is waiting for the server’s admin to approve it.',
    };
  if (approval === 'declined')
    return {
      code: 'account_declined',
      message: 'The server’s admin didn’t approve this account.',
    };
  return null;
}

export interface AuthOptions {
  /** The server's public origin, for example `https://embassy.example.com`. */
  publicUrl: string;
  /** Signs sessions and OAuth state; at least 32 random bytes. */
  secret: string;
  /**
   * The server's storage: Better Auth's database (`Storage.auth`, which only
   * this package opens) and the accounts over it (`Storage.accounts`, D118).
   */
  storage: Pick<Storage, 'auth' | 'accounts'>;
  /** The admin's OpenID Connect provider, when there is one and its discovery answered. */
  oidc?: OidcOptions | undefined;
  /** Sign-in with Google and with Apple, those the admin set up (D190). */
  social?: SocialOptions | undefined;
  /**
   * How the server reaches Apple for the apps' own Sign in with Apple and
   * for revoking it (D250): its keys, token and revocation endpoints. The
   * runtime's fetch when left out.
   */
  appleFetch?:
    | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
    | undefined;
  /**
   * Takes the pending invite for this address, so signing in with a provider
   * makes the invited account with the invite's role; null when there is
   * none. The OpenID Connect provider's own `takeInvite` when left out.
   */
  takeInvite?: ((email: string) => Promise<{ role: Role } | null>) | undefined;
  /** False when the admin turned password sign-in off; on by default. */
  passwordSignIn?: boolean | undefined;
  /** Sign-in and sign-up by email (D191), when someone sends email. */
  email?: EmailSignIn | undefined;
  /** Asked before an account is made at sign-in without an invite (D191). */
  beforeSignUp?: BeforeSignUp | undefined;
  /** Asked about each password someone chooses on a sign-in page (D191). */
  checkPassword?: CheckPassword | undefined;
  /**
   * New people wait for the owner's approval on central's portal (D146): an
   * account the provider's sign-in makes starts `pending`, and no session is
   * made for one that is pending or declined.
   */
  holdNewAccounts?: boolean | undefined;
  /** Whether a username is held for someone, for accounts made at sign-in. */
  isReserved?: ((username: string) => Promise<boolean>) | undefined;
  /**
   * Fetches a client's metadata document. It must refuse redirects and
   * private-network addresses; each adapter supplies one for its runtime.
   */
  fetchClientMetadata: ClientMetadataResourceFetch;
  /**
   * Which assistants may sign in (D132): whether any may register itself
   * (dynamic client registration, off unless set), the hosts whose metadata
   * documents are trusted (`DEFAULT_TRUSTED_ASSISTANTS` unless given) and
   * whether only those may sign in.
   */
  assistants?: AssistantAccess | undefined;
  /**
   * Sends a sign-in link to `email`, when the server offers them. Asked for
   * any address: it sends only to an account that exists, and the answer is
   * the same either way, so the page tells nobody who has an account.
   */
  sendSignInLink?: ((email: string, url: string) => Promise<void>) | undefined;
  /**
   * A cache shared by every instance, which keeps sign-in sessions and
   * verification values beside the database (D61). The database stays the
   * record, so revoking a session deletes it from both.
   */
  cache?: Cache | undefined;
  /**
   * Whether an assistant the person allowed before sees the consent page
   * again: they disconnected it and have not allowed it again (D125), or
   * their accounts are locked (D201). None does, when left out.
   */
  askAgain?: AskAgain | undefined;
  /**
   * Told once a person allowed an assistant on the consent page, before the
   * assistant gets its code: the server makes it take the place of an earlier
   * registration of the same agent (D239).
   */
  assistantAllowed?: AssistantAllowed | undefined;
  /**
   * The web app's sign-in pages, as the server's `AppLinks` names them;
   * left out, the server's own (`LOGIN_PATH`, `CONSENT_PATH`,
   * `RESET_PASSWORD_PATH`). A page on the server is redirected to by its path.
   */
  pages?: AuthPages | undefined;
  /**
   * The key each assistant's tokens carry (D198): given the person, the
   * assistant and what the tokens being refreshed carried, the sealed key for
   * the new ones. Left out, tokens carry none.
   */
  agentKey?: IssueAgentKey | undefined;
  /**
   * Told once a person changed or reset their password (D227), after every
   * refresh token their assistants held was deleted, with those assistants:
   * the server then refuses their access tokens from before.
   */
  passwordChanged?: PasswordChanged | undefined;
  /**
   * External asymmetric signer for access and ID tokens (such as a cloud KMS).
   * Left out, Better Auth generates and rotates `ES512` keys in its `jwks` table.
   */
  tokenSigner?: TokenSigner | undefined;
  /**
   * Signing algorithm requested from `tokenSigner` for OAuth access tokens
   * (`typ: "at+jwt"`). Defaults to `'ES512'`. When set to `'ML-DSA-65'`, access
   * tokens (verified in-process by Embassy) are signed with RFC 9964 `ML-DSA-65`
   * while OIDC ID tokens remain `'ES512'` for compatibility with
   * `id_token_signing_alg_values_supported`.
   */
  tokenAlg?: TokenSigningAlgorithm | undefined;
}

/** Default JWS signing algorithm for issued access and ID tokens. */
export const DEFAULT_SIGNING_ALGORITHM = 'ES512' as const;

/** JWS signing algorithms supported by an external `TokenSigner`. */
export type TokenSigningAlgorithm = 'ES512' | 'ML-DSA-65';

/** One key exposed by an external `TokenSigner`. */
export interface TokenSigningKey {
  readonly id: string;
  readonly alg: string;
  readonly publicKey: JsonWebKey;
  readonly createdAt: Date;
  readonly expiresAt?: Date | undefined;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** External signing provider for OAuth access and ID tokens. */
export interface TokenSigner {
  keys(options?: { refresh?: boolean }): Promise<readonly TokenSigningKey[]>;
  current(alg: TokenSigningAlgorithm): Promise<TokenSigningKey>;
}

/** Which assistants may sign in, as the admin or the deployment set it (D132). */
export interface AssistantAccess {
  /** Dynamic client registration, open to anyone (RFC 7591). */
  registration: boolean;
  /** Hosts whose assistants' metadata documents get a fetch budget of their own. */
  trusted: readonly string[];
  /** Only assistants on `trusted` hosts may sign in. */
  trustedOnly: boolean;
}

/** The pages sign-in sends people to: absolute URLs, the part of `AppLinks` auth uses. */
export interface AuthPages {
  login(): string;
  consent(): string;
  resetPassword(): string;
}

/** The pages `createAuth` was given, for the reset links it makes later. */
const PAGES = new WeakMap<object, { resetPassword: string }>();

/** `pages`' links as Better Auth redirects to them: a path for a page on the server. */
function pagePaths(publicUrl: string, pages: AuthPages | undefined) {
  const base = publicUrl.replace(/\/+$/, '');
  const local = (link: string) => (link.startsWith(`${base}/`) ? link.slice(base.length) : link);
  return {
    login: pages ? local(pages.login()) : LOGIN_PATH,
    consent: pages ? local(pages.consent()) : CONSENT_PATH,
    resetPassword: pages ? local(pages.resetPassword()) : RESET_PASSWORD_PATH,
  };
}

/** Where a password reset link made for `auth` lands. */
export function resetPasswordPage(auth: object): string {
  return PAGES.get(auth)?.resetPassword ?? RESET_PASSWORD_PATH;
}

/** How long one key signs assistants' access tokens and ID tokens, in seconds (D229). */
export const SIGNING_KEY_SECONDS = 90 * 24 * 60 * 60;
/** How long a replaced signing key stays in the JWKS, in seconds (D229). */
export const SIGNING_KEY_GRACE_SECONDS = 30 * 24 * 60 * 60;

/** A signing key as Better Auth's jwt plugin stores it. */
export interface StoredJwk {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Date;
  expiresAt?: Date;
  alg?: string | null;
  crv?: string | null;
}

const textEncoder = new TextEncoder();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJsonBase64Url(value: unknown): string {
  return encodeBase64Url(textEncoder.encode(JSON.stringify(value)));
}

type BetterAuthJwsAlg = 'EdDSA' | 'ES256' | 'ES512' | 'PS256' | 'RS256';
type BetterAuthJwkCrv = 'Ed25519' | 'P-256' | 'P-521';

/** Infers `alg` and `crv` for legacy `jwks` rows created before `alg` was recorded. */
export function inferJwkAlg(key: Pick<StoredJwk, 'publicKey' | 'alg' | 'crv'>): {
  alg: BetterAuthJwsAlg;
  crv?: BetterAuthJwkCrv | undefined;
} {
  if (
    key.alg === 'EdDSA' ||
    key.alg === 'ES256' ||
    key.alg === 'ES512' ||
    key.alg === 'PS256' ||
    key.alg === 'RS256'
  ) {
    const crv =
      key.crv === 'Ed25519' || key.crv === 'P-256' || key.crv === 'P-521' ? key.crv : undefined;
    return { alg: key.alg, ...(crv ? { crv } : {}) };
  }
  try {
    const parsed = JSON.parse(key.publicKey) as { kty?: string; crv?: string };
    if (parsed.kty === 'OKP') return { alg: 'EdDSA', crv: 'Ed25519' };
    if (parsed.kty === 'EC') {
      if (parsed.crv === 'P-521') return { alg: 'ES512', crv: 'P-521' };
      return { alg: 'ES256', crv: 'P-256' };
    }
    if (parsed.kty === 'RSA') return { alg: 'RS256' };
  } catch {
    // Fall through to legacy default below.
  }
  return { alg: 'EdDSA', crv: 'Ed25519' };
}

/** Signs a compact JWS using a deployment-supplied `TokenSigner`. */
async function signCompactJwt(
  signer: TokenSigner,
  accessTokenAlg: TokenSigningAlgorithm,
  payload: Record<string, unknown>,
  header?: { typ?: string; cty?: string },
): Promise<string> {
  // Access tokens (`at+jwt`) are verified solely by Embassy itself, so they can
  // use post-quantum ML-DSA-65 immediately; ID tokens stay ES512 to match
  // OIDC `id_token_signing_alg_values_supported` for external relying parties.
  const alg = header?.typ === 'at+jwt' ? accessTokenAlg : DEFAULT_SIGNING_ALGORITHM;
  const key = await signer.current(alg);
  const protectedHeader: Record<string, unknown> = {
    ...(header ?? {}),
    alg: key.alg,
    kid: key.id,
  };
  const signingInput = `${encodeJsonBase64Url(protectedHeader)}.${encodeJsonBase64Url(payload)}`;
  const signature = await key.sign(textEncoder.encode(signingInput));
  return `${signingInput}.${encodeBase64Url(signature)}`;
}

/**
 * The signing keys, each with its end (D229). A key made before keys were
 * replaced has none, and Better Auth would sign with it for ever: it ends
 * `SIGNING_KEY_SECONDS` after it was made, like every later one. Legacy keys
 * on an earlier algorithm (such as EdDSA after moving to ES512) are retired
 * immediately so a new key is minted on the next sign while the old key stays
 * published in the JWKS for its 30-day grace period.
 */
async function signingKeys(ctx: { context: { adapter: unknown } }) {
  const adapter = ctx.context.adapter as {
    findMany<T>(input: { model: string }): Promise<T[]>;
    update<T>(input: {
      model: string;
      where: { field: string; value: string }[];
      update: Record<string, unknown>;
    }): Promise<T>;
  };
  const keys = await adapter.findMany<StoredJwk>({ model: 'jwks' });
  const now = Date.now();
  const out: {
    id: string;
    publicKey: string;
    privateKey: string;
    createdAt: Date;
    expiresAt?: Date;
    alg?: BetterAuthJwsAlg | undefined;
    crv?: BetterAuthJwkCrv | undefined;
  }[] = [];
  for (const key of keys) {
    const inferred = inferJwkAlg(key);
    let expiresAt = key.expiresAt
      ? new Date(key.expiresAt)
      : new Date(new Date(key.createdAt).getTime() + SIGNING_KEY_SECONDS * 1000);
    if (inferred.alg !== DEFAULT_SIGNING_ALGORITHM && expiresAt.getTime() > now) {
      expiresAt = new Date(now - 1000);
      await adapter.update({
        model: 'jwks',
        where: [{ field: 'id', value: key.id }],
        update: { expiresAt, alg: inferred.alg, ...(inferred.crv ? { crv: inferred.crv } : {}) },
      });
    }
    out.push({
      id: key.id,
      publicKey: key.publicKey,
      privateKey: key.privateKey,
      createdAt: key.createdAt,
      expiresAt,
      alg: inferred.alg,
      ...(inferred.crv ? { crv: inferred.crv } : {}),
    });
  }
  return out;
}

/** Keys Better Auth keeps in a shared cache, apart from the server's own. */
const AUTH_CACHE_PREFIX = 'embassy:auth:';
/** How long a value Better Auth stores without a lifetime is kept: a session's default. */
const SESSION_CACHE_SECONDS = 7 * 24 * 60 * 60;
/**
 * How long an assistant's refresh token lasts: 30 days, a day less than an
 * unused assistant key is kept, so the sweep deletes only keys no token
 * carries (D203).
 */
const ASSISTANT_REFRESH_SECONDS = (AGENT_KEY_IDLE_DAYS - 1) * 24 * 60 * 60;

/**
 * Better Auth's secondary storage over a cache. Its `getAndDelete` and
 * `increment` serve only verification kept in the cache alone and Better
 * Auth's own rate limits, both off here, so they need not be atomic.
 */
function secondaryStorage(cache: Cache) {
  const key = (name: string) => AUTH_CACHE_PREFIX + name;
  return {
    get: (name: string) => cache.get(key(name)),
    set: (name: string, value: string, ttl?: number) =>
      cache.set(key(name), value, ttl && ttl > 0 ? ttl : SESSION_CACHE_SECONDS),
    delete: (name: string) => cache.delete(key(name)),
    getAndDelete: async (name: string) => {
      const value = await cache.get(key(name));
      if (value !== null) await cache.delete(key(name));
      return value;
    },
    increment: async (name: string, ttl?: number) => {
      const count = Number((await cache.get(key(name))) ?? '0') + 1;
      await cache.set(key(name), String(count), ttl && ttl > 0 ? ttl : SESSION_CACHE_SECONDS);
      return count;
    },
  };
}

export function issuer(publicUrl: string): string {
  return `${publicUrl}${AUTH_BASE_PATH}`;
}

export function mcpResource(publicUrl: string): string {
  return `${publicUrl}${MCP_PATH}`;
}

/** Better Auth, set up for the server; never handed outside this package (D118). */
export function betterAuthFor(
  options: AuthOptions,
  apple: AppleNative | null = appleNative(options.social?.apple, options.appleFetch),
) {
  const { oidc, email } = options;
  const social = options.social ?? {};
  const takeInvite = options.takeInvite ?? oidc?.takeInvite;
  /** Each provider set up, by Better Auth's ID: its name for people and its sign-up rule. */
  const providers = new Map<string, { label: string; signUp: OidcSignUp }>();
  if (oidc) providers.set(OIDC_PROVIDER_ID, oidc.settings);
  for (const id of SOCIAL_PROVIDERS) {
    const entry = social[id];
    if (entry) providers.set(id, { label: SOCIAL_LABELS[id], signUp: entry.signUp });
  }
  const isReserved = options.isReserved ?? (async () => false);
  const pages = pagePaths(options.publicUrl, options.pages);
  const assistants = options.assistants ?? {
    registration: false,
    trusted: DEFAULT_TRUSTED_ASSISTANTS,
    trustedOnly: false,
  };
  // Better Auth's database adapter, for hooks that run once it is made.
  let adapterOf = async (): Promise<Parameters<typeof endAssistantGrants>[0]> => {
    throw new Error('Better Auth is not set up yet');
  };
  const auth = betterAuth({
    appName: 'Embassy',
    baseURL: options.publicUrl,
    basePath: AUTH_BASE_PATH,
    secret: options.secret,
    // The storage's opaque handle is Better Auth's own database option.
    // Its reads also see what a request kept unstored (`withProvisionalRows`, D132).
    database: withProvisionalRows(
      options.storage.auth as unknown as Parameters<typeof withProvisionalRows>[0],
    ) as BetterAuthOptions['database'],
    ...(options.cache
      ? {
          secondaryStorage: secondaryStorage(options.cache),
          verification: { storeInDatabase: true },
        }
      : {}),
    session: {
      ...(options.cache ? { storeSessionInDatabase: true } : {}),
      // Adding a passkey needs a recent sign-in, as every change to how an
      // account signs in does (D192).
      freshAge: RECENT_SIGN_IN_SECONDS,
    },
    // UUIDs, as the client API gives every person and record (the apps read
    // them as UUIDs, docs/compatibility.md). Made here rather than by the database, so D1 and
    // Postgres agree.
    advanced: { database: { generateId: () => crypto.randomUUID() } },
    // Apple sends the person back with a form posted from its own page.
    ...(social.apple ? { trustedOrigins: [APPLE_ORIGIN] } : {}),
    // An app's identity token is checked by the apps' sign-in (D250).
    socialProviders: socialProvidersFor(
      social,
      apple?.appIds.length ? (token, nonce) => apple.verify(token, nonce) : undefined,
    ),
    emailAndPassword: {
      enabled: true,
      // Signing up with a password needs open sign-up, and email to confirm
      // the address: until it is confirmed, the password signs nobody in, and
      // signing up again with an address that has an account answers the
      // same as for a new one (D191).
      disableSignUp: !(email?.signUp && options.passwordSignIn !== false),
      requireEmailVerification: true,
      ...(email ? { onExistingUserSignUp: ({ user }) => email.sendAlreadyJoined(user.email) } : {}),
      minPasswordLength: MIN_PASSWORD_LENGTH,
      revokeSessionsOnPasswordReset: true,
      // A reset, by an emailed code or a reset link (an admin's too), ends
      // what the account gave its assistants as well as its sessions (D227).
      onPasswordReset: async ({ user }): Promise<void> =>
        endAssistantGrants(await adapterOf(), user.id, options.passwordChanged),
    },
    // A password that signs in to an unconfirmed address sends a code to
    // confirm it, and the code signs in (D191).
    ...(email
      ? { emailVerification: { sendOnSignIn: true, autoSignInAfterVerification: true } }
      : {}),
    user: {
      additionalFields: {
        role: { type: 'string', required: false, defaultValue: 'member', input: false },
        /** How other people name this person, besides their email address. Lowercase. */
        username: { type: 'string', required: false, unique: true, input: false },
        /** Chosen by the person themselves; it cannot change after that (the client API's `handle_confirmed`). */
        usernameConfirmed: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
        /** Shown to people outside this server's directory once profiles exist (the client API's `public_profile`). */
        publicProfile: { type: 'boolean', required: false, defaultValue: false, input: false },
        /** Their own assistants' requests wait for their approval (the client API's `require_own_agent_approval`, D150). */
        requireOwnAgentApproval: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
        locale: { type: 'string', required: false, defaultValue: 'en-GB', input: false },
        /** An IANA time zone name. */
        timezone: { type: 'string', required: false, defaultValue: 'Europe/London', input: false },
        /**
         * Added by a hook for an address someone's assistant asked (Envoy's
         * guest), not by signing up, an invite or code that brings people
         * over: the only account a first sign-in link is made for (D72).
         */
        guest: { type: 'boolean', required: false, defaultValue: false, input: false },
        /**
         * `pending` while the owner hasn't approved a new person on central's
         * portal, `declined` once they refused (D146); null lets them sign in.
         */
        approval: { type: 'string', required: false, input: false },
      },
    },
    account: {
      // No provider is trusted by name: a provider joins an account only when
      // it says it verified the address (`email_verified`), and only an
      // account whose own address is confirmed, which every account here is.
      accountLinking: { enabled: true, trustedProviders: [] },
      // A provider sign-in's state rides in an encrypted cookie, not a row:
      // anyone can start one before signing in (D133).
      storeStateStrategy: 'cookie',
    },
    // The server limits password attempts itself, in the database (see the server's rate limits).
    rateLimit: { enabled: false },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Signing in with an ID token got elsewhere skips the provider's page,
        // the state and, when the caller leaves it out, the nonce: never over
        // HTTP. Only the apps' Sign in with Apple calls it, from the server,
        // with a nonce it sealed and Apple's code exchanged first (D250).
        if (ctx.path === '/sign-in/social' && ctx.body?.idToken && ctx.request)
          throw new APIError('BAD_REQUEST', {
            code: 'id_token_sign_in_disabled',
            message: 'Sign in on the provider’s own page.',
          });
        // A sign-in link is made only for an account: an address nobody has
        // gets the same answer, and nothing is stored for it (D133).
        if (ctx.path === '/sign-in/magic-link' && typeof ctx.body?.email === 'string') {
          const email = ctx.body.email.trim().toLowerCase();
          if (
            email.endsWith(`@${STAND_IN_DOMAIN}`) ||
            !(await options.storage.accounts.byEmail(email))
          )
            return ctx.json({ status: true });
        }
        if (options.passwordSignIn === false && PASSWORD_PATHS.has(ctx.path))
          throw new APIError('FORBIDDEN', {
            code: 'password_sign_in_off',
            message: 'Password sign-in is off on this server. Use the sign-in button instead.',
          });
        // Two-step sign-in's endpoints that are not served, and changes to
        // how an account signs in without a recent sign-in (D192).
        const stepRefusal = await secondStepRefusal(ctx);
        if (stepRefusal) throw stepRefusal;
        // Codes by email, each only as the settings allow (D191).
        const emailRefusal = emailPathRefusal(ctx.path, ctx.body, {
          email,
          passwords: options.passwordSignIn !== false,
        });
        if (emailRefusal)
          throw new APIError('FORBIDDEN', { code: 'email_sign_in_off', message: emailRefusal });
        // A code typed in lower case or with a space or dash in it is the
        // code that was sent (D226); Better Auth compares exactly.
        if (checksEmailCode(ctx.path) && typeof ctx.body?.otp === 'string')
          (ctx.body as Record<string, unknown>).otp = normalizeEmailCode(ctx.body.otp);
        // A code to confirm an address goes only to an account that has not:
        // for any other it would be a sign-in code, which the settings may
        // not offer. The answer is the same either way.
        if (
          (ctx.path === '/email-otp/send-verification-otp' &&
            ctx.body?.type === 'email-verification') ||
          ctx.path === '/email-otp/verify-email'
        ) {
          const address = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
          const account = await options.storage.accounts.byEmail(address.trim().toLowerCase());
          if (!account || account.emailVerified) {
            if (ctx.path === '/email-otp/verify-email')
              throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP', message: 'Invalid OTP' });
            return ctx.json({ success: true });
          }
        }
        // Each password someone chooses, before it is kept (D191).
        const chosen = options.checkPassword ? chosenPassword(ctx.path, ctx.body) : null;
        if (chosen !== null && chosen.length >= MIN_PASSWORD_LENGTH) {
          const problem = await options.checkPassword!(chosen);
          if (problem)
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_COMPROMISED', message: problem });
        }
        // An assistant on the person's own computer (Claude Code, Codex, an
        // MCP inspector) registers http://localhost redirects and seldom says
        // it is a native app; such a client is one (RFC 8252 7.3), so it may
        // use loopback redirects rather than being refused as a web client.
        if (ctx.path === '/oauth2/register' && nativeByRedirects(ctx.body))
          (ctx.body as Record<string, unknown>).application_type = 'native';
      }),
      // A changed password ends what the account gave its assistants (D227).
      after: afterPasswordChange(options.passwordChanged),
    },
    databaseHooks: {
      user: {
        create: {
          // Accounts are made by the server's own code, outside any auth
          // endpoint; by a provider's sign-in under its sign-up rule; and by
          // signing up with a code or a password when anyone may join (D191).
          before: async (user, context) => {
            if (!context) return { data: user };
            // The provider's callback names it in its path; the apps' Sign in
            // with Apple, the one sign-in with an ID token, in its body (D250).
            const providerId = String(
              context.params?.id ??
                (context.path === '/sign-in/social' && context.body?.idToken
                  ? context.body.provider
                  : ''),
            );
            const provider = providers.get(providerId);
            const method: SignUpMethod | null = provider
              ? (providerId as SignUpMethod)
              : context.path === '/sign-up/email'
                ? 'password'
                : context.path === '/sign-in/email-otp'
                  ? 'code'
                  : null;
            if (!method || (provider && !takeInvite))
              throw new APIError('FORBIDDEN', {
                message: 'Accounts are created by invitation only.',
              });
            // Better Auth refuses to join an existing account without a verified
            // address; a new one needs it too, or anyone could claim an address
            // before its owner is invited. A password account confirms its
            // address with a code before its password signs anyone in.
            if (provider && user.emailVerified !== true)
              refuse(
                'email_not_verified',
                `${provider.label} has not verified this email address.`,
              );
            const email = user.email.toLowerCase();
            if (email.endsWith(`@${STAND_IN_DOMAIN}`))
              refuse('not_invited', 'This address cannot sign in here.');
            // An invite is taken only by a sign-in that proved the address:
            // a password does not, until its code comes back.
            const invite = method === 'password' ? null : ((await takeInvite?.(email)) ?? null);
            const open = provider ? provider.signUp === 'open' : Boolean(options.email?.signUp);
            if (!invite && !open)
              refuse('not_invited', 'There is no account or invitation for this address.');
            if (!invite && options.beforeSignUp) {
              const refusal = await options.beforeSignUp({
                email,
                method,
                request: context.request,
              });
              // Not 403: Better Auth answers a refused password sign-up as
              // if it worked, which would leave the person waiting for a code.
              if (refusal)
                throw new APIError('BAD_REQUEST', { code: 'sign_up_refused', message: refusal });
            }
            const username = await usernameFor(
              email,
              async (candidate) =>
                Boolean(await options.storage.accounts.byUsername(candidate)) ||
                (await isReserved(candidate)),
            );
            return {
              data: {
                ...user,
                email,
                name: user.name?.trim() || email.split('@')[0]!,
                image: null,
                role: invite?.role ?? 'member',
                username,
                usernameConfirmed: false,
                ...(options.holdNewAccounts ? { approval: 'pending' } : {}),
              },
            };
          },
        },
      },
      session: {
        create: {
          // Nobody waiting for the owner's approval, or declined, signs in
          // (D146): every way in (a password, the provider, a sign-in link, a
          // first sign-in link, the phone apps) makes a session here.
          before: async (session) => {
            const owner = await options.storage.accounts.find(idOf('user', session.userId));
            const refused = approvalRefusal(owner?.approval);
            if (refused) refuse(refused.code, refused.message);
            return { data: session };
          },
        },
      },
      account: {
        create: {
          // A stand-in for a person on another server never gets a sign-in.
          // An account that signs in with a provider is known by its subject
          // there from then on: another subject with the same address does not
          // join it, so a provider that lets anyone assert an address (an
          // organisation's own single sign-on) or that gives an address to
          // someone new cannot take it over (D138, D190).
          before: async (account, context) => {
            if (!context || !providers.has(account.providerId)) return { data: account };
            const adapter = context.context.internalAdapter;
            const owner = await adapter.findUserById(account.userId);
            if (!owner || owner.email.endsWith(`@${STAND_IN_DOMAIN}`))
              refuse('not_invited', 'This address cannot sign in here.');
            const signIns = await adapter.findAccounts(account.userId);
            if (
              signIns.some(
                (one) =>
                  one.providerId === account.providerId && one.accountId !== account.accountId,
              )
            )
              refuse(
                'identity_link_required',
                `This account signs in with another ${providers.get(account.providerId)!.label} identity.`,
              );
            return { data: account };
          },
        },
      },
    },
    plugins: [
      // First, so a sign-in that still needs its second step makes no
      // session that an assistant's sign-in could go on with (D192).
      ...secondStepPlugins(options.publicUrl, pages.login),
      ...(oidc ? [oidcPlugin(oidc)] : []),
      firstSignInPlugin(pages.login),
      jwt(
        options.tokenSigner
          ? {
              jwt: {
                issuer: issuer(options.publicUrl),
                sign: (payload, header) =>
                  signCompactJwt(
                    options.tokenSigner!,
                    options.tokenAlg ?? DEFAULT_SIGNING_ALGORITHM,
                    payload,
                    header,
                  ),
              },
              jwks: {
                remoteUrl: `${issuer(options.publicUrl)}/jwks`,
                keyPairConfig: { alg: DEFAULT_SIGNING_ALGORITHM },
              },
            }
          : {
              jwt: { issuer: issuer(options.publicUrl) },
              // The signing key is replaced every 90 days, and the old one stays
              // published in the JWKS for 30 more, far past the last token it
              // signed (an hour for an access token) (D229).
              jwks: {
                keyPairConfig: { alg: DEFAULT_SIGNING_ALGORITHM },
                rotationInterval: SIGNING_KEY_SECONDS,
                gracePeriod: SIGNING_KEY_GRACE_SECONDS,
              },
              adapter: { getJwks: signingKeys },
            },
      ),
      mcp({
        loginPage: pages.login,
        consentPage: pages.consent,
        resource: mcpResource(options.publicUrl),
        allowDynamicClientRegistration: assistants.registration,
        allowUnauthenticatedClientRegistration: true,
        refreshTokenExpiresIn: ASSISTANT_REFRESH_SECONDS,
        ...(options.agentKey ? agentKeyTokens(options.agentKey) : {}),
      }),
      rememberedConsentPlugin(options.askAgain, options.assistantAllowed),
      assistantDiscoveryPlugin({
        fetchClientMetadata: options.fetchClientMetadata,
        trusted: assistants.trusted,
        trustedOnly: assistants.trustedOnly,
      }),
      ...(email ? [emailCodePlugin(email)] : []),
      ...(options.sendSignInLink
        ? [
            magicLink({
              disableSignUp: true,
              expiresIn: MAGIC_LINK_SECONDS,
              // Only a hash is stored, so the database alone opens no link.
              storeToken: 'hashed',
              sendMagicLink: ({ email, url }) => options.sendSignInLink!(email, url),
            }),
          ]
        : []),
    ],
    telemetry: { enabled: false },
  });
  adapterOf = async () =>
    (await auth.$context).adapter as unknown as Parameters<typeof endAssistantGrants>[0];
  PAGES.set(auth, { resetPassword: pages.resetPassword });
  return auth;
}

/** Better Auth as `betterAuthFor` sets it up; internal to this package. */
export type BetterAuthInstance = ReturnType<typeof betterAuthFor>;

/**
 * Sign in with Apple from the apps' own button (D250). The app asks Apple
 * for the person with a nonce the server sealed, and sends the server what
 * Apple gave it: an identity token for the app's bundle ID and a one-time
 * authorization code. The server checks the token is Apple's, for one of its
 * apps, made in the last hour with that nonce, then exchanges the code at
 * Apple, which proves it fresh and gives the refresh token that revoking the
 * person's sign-in on account deletion needs. Apple's keys, token and
 * revocation endpoints are reached with the server's own fetch.
 */
import { idOf, type Id } from '@embassys/storage';
import { APIError } from 'better-auth/api';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose';
import * as z from 'zod';
import type { BetterAuthInstance } from './auth.ts';
import { APPLE_ORIGIN, appleClientSecret, type AppleSignIn } from './social.ts';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const KEYS_URL = `${APPLE_ORIGIN}/auth/keys`;
const TOKEN_URL = `${APPLE_ORIGIN}/auth/token`;
const REVOKE_URL = `${APPLE_ORIGIN}/auth/revoke`;
/** How long Apple's signing keys are kept before they are fetched again. */
const KEYS_MS = 60 * 60 * 1000;
/** How old an app's identity token may be. */
const TOKEN_AGE = '1h';

/** SHA-256 of the nonce as lowercase hex, which the app gives Apple as the request's nonce. */
export async function appleNonceHash(nonce: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What an identity token claims, read without checking it; null for one that is not a JWT. */
export function appleClaims(token: string): { sub: string; aud: string } | null {
  try {
    const { sub, aud } = decodeJwt(token);
    return typeof sub === 'string' && typeof aud === 'string' ? { sub, aud } : null;
  } catch {
    return null;
  }
}

const tokenAnswer = z.object({
  id_token: z.string().min(1),
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
});

/** Apple's tokens for an app's authorization code. */
export interface AppleTokens {
  idToken: string;
  accessToken?: string | undefined;
  refreshToken?: string | undefined;
}

export interface AppleNative {
  /** The apps' bundle IDs. */
  appIds: readonly string[];
  /** Whether an identity token is Apple's, for one of the apps, under an hour old, made with `nonce`. */
  verify(token: string, nonce: string | undefined): Promise<boolean>;
  /** Exchanges an app's authorization code at Apple; null when Apple refuses it. */
  exchange(code: string, appId: string): Promise<AppleTokens | null>;
  /**
   * Revokes a token at Apple as the client it was issued to (the Services ID
   * for the web sign-in, an app's bundle ID for its own button), named by the
   * audience of the identity token kept with it: whether Apple accepted it.
   */
  revoke(token: string, hint: 'refresh_token' | 'access_token', clientId: string): Promise<boolean>;
}

/**
 * Apple's side of the apps' sign-in and of revoking, or null where Apple is
 * not set up. With no apps, only revoking the web sign-in's tokens works.
 */
export function appleNative(
  apple: Omit<AppleSignIn, 'signUp'> | undefined,
  fetch: Fetch = globalThis.fetch,
): AppleNative | null {
  if (!apple) return null;
  const appIds = apple.appIds ?? [];
  let keys: { set: ReturnType<typeof createLocalJWKSet>; until: number } | null = null;
  const keySet = async () => {
    if (keys && keys.until > Date.now()) return keys.set;
    const answer = await fetch(KEYS_URL, { headers: { accept: 'application/json' } });
    if (!answer.ok) throw new Error(`Apple's keys answered ${answer.status}`);
    keys = {
      set: createLocalJWKSet((await answer.json()) as JSONWebKeySet),
      until: Date.now() + KEYS_MS,
    };
    return keys.set;
  };
  const secrets = new Map<string, { clientSecret: string; renewAt: number }>();
  const secretFor = async (clientId: string) => {
    const known = secrets.get(clientId);
    if (known && known.renewAt > Date.now()) return known.clientSecret;
    const signed = await appleClientSecret({ ...apple, clientId });
    secrets.set(clientId, signed);
    return signed.clientSecret;
  };
  const post = async (url: string, form: Record<string, string>) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form),
    });

  return {
    appIds,
    async verify(token, nonce) {
      if (!appIds.length) return false;
      try {
        const { payload } = await jwtVerify(token, await keySet(), {
          issuer: APPLE_ORIGIN,
          audience: [...appIds],
          algorithms: ['RS256'],
          maxTokenAge: TOKEN_AGE,
          clockTolerance: 30,
        });
        // The app gives Apple the nonce's hash; nothing is accepted without one.
        return Boolean(nonce) && payload.nonce === (await appleNonceHash(nonce!));
      } catch {
        return false;
      }
    },
    async exchange(code, appId) {
      if (!appIds.includes(appId)) return null;
      const answer = await post(TOKEN_URL, {
        client_id: appId,
        client_secret: await secretFor(appId),
        code,
        grant_type: 'authorization_code',
      });
      if (!answer.ok) return null;
      const parsed = tokenAnswer.safeParse(await answer.json().catch(() => null));
      if (!parsed.success) return null;
      return {
        idToken: parsed.data.id_token,
        accessToken: parsed.data.access_token,
        refreshToken: parsed.data.refresh_token,
      };
    },
    async revoke(token, hint, clientId) {
      if (clientId !== apple.clientId && !appIds.includes(clientId)) return false;
      const answer = await post(REVOKE_URL, {
        client_id: clientId,
        client_secret: await secretFor(clientId),
        token,
        token_type_hint: hint,
      });
      return answer.ok;
    },
  };
}

/** What an app sends after its own Sign in with Apple (D250). */
export interface AppleTokenSignIn {
  /** The identity token Apple gave the app. */
  identityToken: string;
  /** The nonce the server sealed, whose hash the app gave Apple. */
  nonce: string;
  /** The one-time code Apple gave the app with the token. */
  authorizationCode: string;
  /** The name Apple shares on the first sign-in only, which Better Auth keeps for a new account. */
  name?: { firstName?: string | undefined; lastName?: string | undefined } | undefined;
}

/** Who signed in, or why not: the client API's reason, status and words. */
export type AppleSignInResult =
  | { userId: Id<'user'> }
  | { refused: string; status: 401 | 403 | 404 | 409; message: string };

const INVALID = {
  refused: 'invalid_apple_sign_in',
  status: 401,
  message: 'Sign in with Apple didn’t work. Try again.',
} as const;

/**
 * Signs in with what an app's own Sign in with Apple gave it (D250): the
 * token checked, the code exchanged at Apple for the same person, then Better
 * Auth's sign-in with the token, which makes or joins the account by the
 * same rules as the web sign-in (D190). Its browser session is ended: the
 * route gives the app a phone session instead.
 */
export async function signInWithApple(
  auth: BetterAuthInstance,
  apple: AppleNative | null,
  input: AppleTokenSignIn,
): Promise<AppleSignInResult> {
  if (!apple?.appIds.length)
    return {
      refused: 'apple_sign_in_off',
      status: 404,
      message: 'This server doesn’t take Sign in with Apple from its apps.',
    };
  const claims = appleClaims(input.identityToken);
  if (!claims || !apple.appIds.includes(claims.aud)) return INVALID;
  if (!(await apple.verify(input.identityToken, input.nonce))) return INVALID;
  const tokens = await apple.exchange(input.authorizationCode, claims.aud);
  if (!tokens || appleClaims(tokens.idToken)?.sub !== claims.sub) return INVALID;
  const name =
    input.name?.firstName || input.name?.lastName
      ? {
          name: {
            ...(input.name.firstName ? { firstName: input.name.firstName } : {}),
            ...(input.name.lastName ? { lastName: input.name.lastName } : {}),
          },
        }
      : {};
  let signedIn: { token: string; user: { id: string } };
  try {
    signedIn = (await auth.api.signInSocial({
      body: {
        provider: 'apple',
        idToken: {
          token: input.identityToken,
          nonce: input.nonce,
          ...(tokens.accessToken ? { accessToken: tokens.accessToken } : {}),
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
          ...(Object.keys(name).length ? { user: name } : {}),
        },
        disableRedirect: true,
      },
      headers: new Headers(),
    })) as unknown as { token: string; user: { id: string } };
  } catch (failure) {
    if (!(failure instanceof APIError)) throw failure;
    const body = failure.body as { code?: string; message?: string } | undefined;
    const code = body?.code?.toLowerCase();
    // The refusals the web sign-in shows, in their own words (D146, D138).
    if (failure.status === 'FORBIDDEN' && code)
      return { refused: code, status: 403, message: body?.message ?? code };
    if (failure.status === 'CONFLICT' && code)
      return { refused: code, status: 409, message: body?.message ?? code };
    return INVALID;
  }
  const { internalAdapter } = await auth.$context;
  // Better Auth keeps the token but not the refresh token, which revoking needs.
  const account = await internalAdapter.findAccountByKey({
    providerId: 'apple',
    accountId: claims.sub,
  });
  if (account && tokens.refreshToken)
    await internalAdapter.updateAccount(account.id, { refreshToken: tokens.refreshToken });
  await internalAdapter.deleteSession(signedIn.token);
  return { userId: idOf('user', signedIn.user.id) };
}

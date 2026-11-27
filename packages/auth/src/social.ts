/**
 * Sign-in with Google and with Apple (D190), through Better Auth's own
 * providers for them, beside or instead of the admin's OpenID Connect
 * provider (D62). Each is the admin's own client at Google or Apple, and
 * follows the same rules for who gets in: the person is the provider's
 * subject, their address counts only when the provider verified it, and a
 * new account is made only for an invite or when the admin opened sign-up.
 *
 * Apple's client secret is a JWT the server signs with the admin's Sign in
 * with Apple key; it lasts at most six months, so the server signs a new one
 * when it is rebuilt and is rebuilt before the old one ends (`expiresAt`).
 */
import { importPKCS8, SignJWT } from 'jose';
import type { OidcSignUp } from './oidc.ts';

/** The providers Better Auth signs in with by name; their callbacks are `/api/auth/callback/<id>`. */
export const SOCIAL_PROVIDERS = ['google', 'apple'] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDERS)[number];

/** What the button says after "Continue with". */
export const SOCIAL_LABELS: Record<SocialProviderId, string> = { google: 'Google', apple: 'Apple' };

/** Google's OAuth client for signing in, as the admin saved it. */
export interface GoogleSignIn {
  clientId: string;
  clientSecret: string;
  signUp: OidcSignUp;
}

/**
 * Sign in with Apple as the admin saved it: the Services ID (the client ID),
 * the team, and the key Apple gave for Sign in with Apple (its ID and its
 * `.p8` text).
 */
export interface AppleSignIn {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
  signUp: OidcSignUp;
  /**
   * The bundle IDs of the deployment's apps whose own Sign in with Apple
   * button signs in (D250), each in the team's group with the Services ID;
   * none leaves the apps on the web sign-in.
   */
  appIds?: readonly string[] | undefined;
}

/** The providers the admin set up; null for one that is not. */
export interface SocialSignIns {
  google: GoogleSignIn | null;
  apple: AppleSignIn | null;
}

/** Apple's issuer, which is also the audience of its client secret and the origin of its callback. */
export const APPLE_ORIGIN = 'https://appleid.apple.com';
/** How long a signed Apple client secret lasts: Apple allows six months at most. */
const APPLE_SECRET_SECONDS = 180 * 24 * 60 * 60;
/** How long before its end the server signs a new one. */
const APPLE_RENEW_SECONDS = 30 * 24 * 60 * 60;

const TEAM_OR_KEY = /^[A-Z0-9]{10}$/;
/** An app's bundle ID: reverse-DNS words of letters, digits and dashes. */
const APP_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const PEM = /^-----BEGIN PRIVATE KEY-----\s+[A-Za-z0-9+/=\s]+-----END PRIVATE KEY-----$/;

/**
 * What is wrong with the shape of Apple's settings, for the admin or the
 * deployment; null when they look right. `appleProblem` also reads the key.
 */
export function appleShapeProblem(apple: Omit<AppleSignIn, 'signUp'>): string | null {
  if (!/^[\w.-]{1,255}$/.test(apple.clientId))
    return 'Paste the Services ID, such as com.example.signin.';
  if (!TEAM_OR_KEY.test(apple.teamId)) return 'The team ID is 10 letters and digits.';
  if (!TEAM_OR_KEY.test(apple.keyId)) return 'The key ID is 10 letters and digits.';
  if (apple.appIds?.some((id) => !APP_ID.test(id)))
    return 'Each app is its bundle ID, such as com.example.app.';
  if (!PEM.test(apple.privateKey.trim()))
    return 'Paste the whole key file (.p8), from -----BEGIN PRIVATE KEY----- to its end.';
  return null;
}

/** What is wrong with Apple's settings, for the admin; null when they can be used. */
export async function appleProblem(apple: Omit<AppleSignIn, 'signUp'>): Promise<string | null> {
  const shape = appleShapeProblem(apple);
  if (shape) return shape;
  try {
    await importPKCS8(apple.privateKey.trim(), 'ES256');
  } catch {
    return 'Paste the whole key file (.p8), from -----BEGIN PRIVATE KEY----- to its end.';
  }
  return null;
}

/**
 * Apple's client secret: a JWT signed with the admin's key (ES256), naming
 * the team as issuer and the Services ID as subject, and when the server
 * should sign the next one.
 */
export async function appleClientSecret(
  apple: Pick<AppleSignIn, 'clientId' | 'teamId' | 'keyId' | 'privateKey'>,
  now = Date.now(),
): Promise<{ clientSecret: string; renewAt: number }> {
  const issuedAt = Math.floor(now / 1000);
  const key = await importPKCS8(apple.privateKey.trim(), 'ES256');
  const clientSecret = await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: apple.keyId })
    .setIssuer(apple.teamId)
    .setSubject(apple.clientId)
    .setAudience(APPLE_ORIGIN)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + APPLE_SECRET_SECONDS)
    .sign(key);
  return { clientSecret, renewAt: (issuedAt + APPLE_SECRET_SECONDS - APPLE_RENEW_SECONDS) * 1000 };
}

/** The providers as `createAuth` takes them: Apple's with the client secret already signed. */
export interface SocialOptions {
  google?: GoogleSignIn | undefined;
  apple?: (AppleSignIn & { clientSecret: string }) | undefined;
}

/** The person's picture stays their own choice here; neither provider's is kept. */
const noPicture = () => ({ image: undefined });

/**
 * Better Auth's `socialProviders` for the providers set up. Apple's checks an
 * app's identity token itself (`verifyAppleToken`, D250); a token sent to
 * `/sign-in/social` is refused before it gets there.
 */
export function socialProvidersFor(
  social: SocialOptions,
  verifyAppleToken?: (token: string, nonce: string | undefined) => Promise<boolean>,
) {
  return {
    ...(social.google
      ? {
          google: {
            clientId: social.google.clientId,
            clientSecret: social.google.clientSecret,
            // Google asks which account each time, so a shared browser picks the right one.
            prompt: 'select_account' as const,
            mapProfileToUser: noPicture,
            // Signing in here only on Google's own page.
            disableIdTokenSignIn: true,
          },
        }
      : {}),
    ...(social.apple
      ? {
          apple: {
            clientId: social.apple.clientId,
            clientSecret: social.apple.clientSecret,
            mapProfileToUser: noPicture,
            // Only the apps' tokens, checked here; none at all without apps.
            ...(verifyAppleToken
              ? { verifyIdToken: verifyAppleToken }
              : { disableIdTokenSignIn: true }),
          },
        }
      : {}),
  };
}

/**
 * Sign-in with the admin's OpenID Connect provider (D62), and with Google and
 * Apple (D190): finding them when the server is built and sending a browser
 * straight to one. The admin's setup page behind `/app/admin/sign-in` is
 * `./routes/admin/sign-in.ts`.
 */
import {
  appleClientSecret,
  discoverOidc,
  type EmbassyAuth,
  type OidcOptions,
  type OidcSettings,
  type ProviderSignIn,
  type SocialOptions,
  type SocialSignIns,
} from '@embassys/auth';
import type { Fetch } from '@embassys/connector-sdk';
import type { Storage } from '@embassys/storage';
import type { Context } from 'hono';
import { messageOf, type Log } from './log.ts';

/** How long a server whose provider did not answer waits before it looks again. */
const OIDC_RETRY_MS = 60_000;

/**
 * The provider for this build, found from its discovery document. When it
 * does not answer, the server is built without it and looks again a minute
 * later (`retryAt`), so a slow provider never holds every request up. With
 * the deployment's own sign-in (`signIn`, D81) there is nothing to find.
 */
export async function findOidc(
  saved: OidcSettings | null,
  {
    fetch,
    storage,
    log,
    signIn,
  }: { fetch: Fetch; storage: Storage; log: Log; signIn?: ProviderSignIn },
): Promise<{ oidc?: OidcOptions; retryAt?: number }> {
  if (!saved) return {};
  const takeInvite = inviteTaker(storage);
  // The deployment's own sign-in with the provider needs no discovery (D81).
  if (signIn) return { oidc: { settings: saved, signIn, fetch, takeInvite } };
  const found = await discoverOidc(saved.issuer, fetch);
  if ('problem' in found || found.discovery.issuer !== saved.issuer) {
    log.error('oidc.unavailable', {
      problem: 'problem' in found ? found.problem : 'the issuer changed',
    });
    return { retryAt: Date.now() + OIDC_RETRY_MS };
  }
  return {
    oidc: {
      settings: saved,
      discovery: found.discovery,
      fetch,
      takeInvite,
    },
  };
}

/** Takes the pending invite for an address, once, so signing in makes the invited account. */
export function inviteTaker(storage: Storage) {
  return async (email: string) => {
    const invite = (await storage.system.invites.list(new Date())).find(
      (pending) => pending.email === email,
    );
    if (!invite || !(await storage.system.invites.remove(invite.id))) return null;
    return { role: invite.role };
  };
}

/**
 * Google and Apple as the server signs in with them (D190): Apple's client
 * secret signed now, with when to sign the next one (`renewAt`, when the
 * server is built again). An Apple key that cannot sign leaves Apple out, and
 * the server tries again a minute later.
 */
export async function findSocial(
  saved: SocialSignIns,
  log: Log,
): Promise<{ social: SocialOptions; renewAt?: number }> {
  const social: SocialOptions = saved.google ? { google: saved.google } : {};
  if (!saved.apple) return { social };
  try {
    const { clientSecret, renewAt } = await appleClientSecret(saved.apple);
    return { social: { ...social, apple: { ...saved.apple, clientSecret } }, renewAt };
  } catch (failure) {
    log.error('apple.unavailable', { message: messageOf(failure) });
    return { social, renewAt: Date.now() + OIDC_RETRY_MS };
  }
}

/**
 * Starts a sign-in with the provider from the server, as Better Auth's own
 * `/sign-in/social` does for the page, and sends the browser there with the
 * state cookie; null when it cannot start.
 */
export async function startOidc(
  auth: EmbassyAuth,
  c: Context,
  log: Log,
  input: {
    /** Google or Apple (D190); the OpenID Connect provider when left out. */
    provider?: string | undefined;
    callbackURL: string;
    errorCallbackURL: string;
    hints: Record<string, string>;
    oauthQuery?: string | undefined;
  },
): Promise<Response | null> {
  try {
    const started = await auth.sessions.startProviderSignIn(c.req.raw.headers, input);
    if (!started.ok) return null;
    const { url } = (await started.json()) as { url?: string };
    if (!url) return null;
    const response = c.redirect(url, 302);
    for (const cookie of started.headers.getSetCookie())
      response.headers.append('set-cookie', cookie);
    return response;
  } catch (failure) {
    log.error('oidc.start_failed', { message: messageOf(failure) });
    return null;
  }
}

/**
 * The provider that is the only way to sign in, by Better Auth's ID (`oidc`,
 * `google` or `apple`): passwords are off, no sign-in links or codes by
 * email are offered, and exactly one provider can be used. Null when the
 * sign-in page has a choice.
 */
/**
 * Whether two-step sign-in is offered (D192): only where a password, a code
 * by email or a sign-in link signs in, the ways it asks again after.
 */
export function secondStepOffered(s: {
  value: { passwordSignIn: boolean; signInLinks: boolean; emailCodes: boolean };
  mail: unknown;
}): boolean {
  return s.value.passwordSignIn || Boolean((s.value.signInLinks || s.value.emailCodes) && s.mail);
}

export function onlyProvider(s: {
  oidc: OidcOptions | undefined;
  social: SocialOptions;
  value: { passwordSignIn: boolean; signInLinks: boolean; emailCodes: boolean };
  mail: unknown;
}): string | null {
  if (secondStepOffered(s)) return null;
  const ways = [
    ...(s.oidc ? ['oidc'] : []),
    ...(s.social.google ? ['google'] : []),
    ...(s.social.apple ? ['apple'] : []),
  ];
  return ways.length === 1 ? ways[0]! : null;
}

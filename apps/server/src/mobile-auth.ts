/**
 * Sign-in and connecting for the Embassys phone apps (`/auth/mobile/*`, docs/compatibility.md).
 * The app opens a browser at `/auth/mobile/authorize`, the person signs in on
 * the app's sign-in page, and the browser hands a one-minute code back to the
 * app's callback (`<scheme>://auth`, its platform's app in `clients`, D112);
 * the app trades it, with its PKCE verifier, for a session token it sends as
 * `X-Envoy-Mobile-Session` or the deployment's own header. The browser is signed
 * out once it hands over, so no session stays behind in it.
 *
 * When the admin's OpenID Connect provider is the only way to sign in, the
 * browser goes straight to it, with the app's
 * `screen_hint` and, on Android, `max_age=0` (D62).
 */
import { type EmbassyAuth } from '@embassys/auth';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { MobilePlatform } from './clients.ts';

/**
 * A phone app's platform. A client chooses a platform, never a URL: the
 * browser hands control back to that platform's app (`appOn`, `appCallback`
 * in `./clients.ts`); PKCE, not the scheme, protects the code.
 */
export type Platform = MobilePlatform;
/** Starts an Android attempt's connection marker, so a late return still reaches that app. */
export const ANDROID_MARKER = 'a.';
/** How long a started sign-in or connection waits: ten minutes. */
export const PENDING_SECONDS = 600;
/** How long the app has to trade its code: one minute. */
export const EXCHANGE_SECONDS = 60;
/** The app page a phone's sign-in returns to once the person signed in. */
export const MOBILE_RETURN = '/app/mobile/return';
/** The page of another server's web app that a web sign-in returns to, with the code (D152). */
export const WEB_APP_RETURN = '/app/servers/return';
export const LOGIN_COOKIE = 'embassy_mobile_login';
/**
 * Set when the browser was already signed in as the app opened it: the
 * return then hands over only on the person's own "Continue" (D137).
 */
export const CONFIRM_COOKIE = 'embassy_mobile_confirm';
export const CONNECT_COOKIE = 'embassy_mobile_connect';

/**
 * What the OpenID Connect provider is asked besides the sign-in: the app's
 * `screen_hint`, and on Android `max_age=0`, since a
 * Custom Tab can keep the provider's session after the app signed out.
 */
export interface ProviderHints {
  screen_hint: 'sign-in' | 'sign-up';
  max_age?: '0';
}
export interface PendingConnect {
  url: string;
  state: string;
  platform: Platform;
}

/**
 * What the provider sent back to a phone app's connect, kept under a one-time
 * handle the browser hands to the app as `session_uri`. Nothing is saved in
 * the browser, which anyone can be sent to: the app finishes with its own
 * session, and only the owner who started the connect can.
 */
export interface ProviderReturn {
  connector: string;
  state: string;
  code: string;
}
export const providerReturnKey = (handle: string) => `mobile-connect-finish:${handle}`;

/** Whether this browser is connecting an account for a phone app. */
export async function mobileConnecting(c: Context, auth: EmbassyAuth): Promise<boolean> {
  const marker = getCookie(c, CONNECT_COOKIE);
  if (!marker) return false;
  return (await auth.sessions.peek<PendingConnect>(`mobile-connect-return:${marker}`)) !== null;
}

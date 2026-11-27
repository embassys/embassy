/**
 * The phone apps sign in through a browser and then hold a session token of
 * their own, sent as `X-Envoy-Mobile-Session`, the header they already send
 * (docs/compatibility.md). Here that token is a Better Auth session that lives
 * 30 days from its last use; the short-lived steps in between are Better Auth
 * verification values.
 */
import type { Id } from '@embassys/storage';
import type { BetterAuthInstance as Auth } from './auth.ts';

/** How long a phone stays signed in without being used: 30 days. */
export const MOBILE_SESSION_SECONDS = 30 * 24 * 60 * 60;
/** A used session's end moves forward at most this often, to spare a write per call. */
const MOBILE_REFRESH_MS = 24 * 60 * 60 * 1000;
/**
 * Another server's web app holds its session in the browser tab, so it is
 * short: an hour from its last use, and never more than 12 hours from sign-in
 * (D152). Its user agent starts with this, which is how it is told apart.
 */
export const WEB_SESSION_AGENT = 'embassy-web-app;';
export const WEB_SESSION_SECONDS = 60 * 60;
const WEB_SESSION_MAX_MS = 12 * 60 * 60 * 1000;
const WEB_REFRESH_MS = 5 * 60 * 1000;

/** Keeps `value` under `identifier` for `seconds`, for one later step to take. */
export async function holdValue(
  auth: Auth,
  identifier: string,
  value: unknown,
  seconds: number,
): Promise<void> {
  const context = await auth.$context;
  await context.internalAdapter.createVerificationValue({
    identifier,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + seconds * 1000),
  });
}

/** What `identifier` holds while it lasts, leaving it in place. */
export async function peekValue<T>(auth: Auth, identifier: string): Promise<T | null> {
  const context = await auth.$context;
  const row = await context.internalAdapter.findVerificationValue(identifier);
  return row && row.expiresAt > new Date() ? (JSON.parse(row.value) as T) : null;
}

/** What `identifier` holds, once: only the first caller gets it. */
export async function takeValue<T>(auth: Auth, identifier: string): Promise<T | null> {
  const context = await auth.$context;
  const row = await context.internalAdapter.consumeVerificationValue(identifier);
  return row ? (JSON.parse(row.value) as T) : null;
}

/** A new phone session for `userId`, or another server's web app's (`web`); its token is what the app sends back. */
export async function createMobileSession(
  auth: Auth,
  userId: Id<'user'>,
  userAgent: string,
  web = false,
): Promise<string> {
  const context = await auth.$context;
  const seconds = web ? WEB_SESSION_SECONDS : MOBILE_SESSION_SECONDS;
  const session = await context.internalAdapter.createSession(
    userId,
    false,
    {
      expiresAt: new Date(Date.now() + seconds * 1000),
      userAgent: web ? `${WEB_SESSION_AGENT} ${userAgent}` : userAgent,
    },
    true,
  );
  return session.token;
}

/**
 * The person a phone session belongs to while it lasts; each use keeps it 30
 * more days, or a web app's an hour more, up to its 12 hours.
 */
export async function mobileSessionUser(auth: Auth, token: string) {
  if (!token) return null;
  const context = await auth.$context;
  const found = await context.internalAdapter.findSession(token);
  if (!found) return null;
  const now = Date.now();
  const { session } = found;
  if (session.expiresAt.getTime() <= now) return null;
  const web = session.userAgent?.startsWith(WEB_SESSION_AGENT) ?? false;
  const expiresAt = web
    ? new Date(
        Math.min(
          now + WEB_SESSION_SECONDS * 1000,
          session.createdAt.getTime() + WEB_SESSION_MAX_MS,
        ),
      )
    : new Date(now + MOBILE_SESSION_SECONDS * 1000);
  if (
    expiresAt.getTime() - session.expiresAt.getTime() >
    (web ? WEB_REFRESH_MS : MOBILE_REFRESH_MS)
  )
    await context.internalAdapter.updateSession(token, { expiresAt });
  return found.user;
}

/** Ends a session, so its token stops working. */
export async function endSession(auth: Auth, token: string): Promise<void> {
  const context = await auth.$context;
  await context.internalAdapter.deleteSession(token);
}

/**
 * Two-step sign-in and passkeys (D192).
 *
 * Two-step sign-in is optional for each person: an authenticator app's
 * six-digit code (TOTP) after a password, a code by email or a sign-in link,
 * with ten backup codes that each work once for a lost phone. Losing both
 * means asking an admin: email never stands in for the second step, or it
 * would be the only step for anyone who holds the mailbox. Google, Apple and
 * the admin's provider ask their own second step, so their sign-ins are not
 * asked again, and a passkey is two steps by itself.
 *
 * Passkeys sign in with the device's lock (Face ID, a fingerprint, a PIN) or a
 * security key, bound to the server's own address so a lookalike site cannot
 * use one. Anyone signed in can add one.
 *
 * Turning two-step sign-in on or off, making new backup codes, and adding or
 * removing a passkey each need a sign-in in the last `RECENT_SIGN_IN_SECONDS`,
 * so a browser left signed in cannot change how its account signs in.
 */
import { passkey } from '@better-auth/passkey';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import type { BetterAuthPlugin } from 'better-auth';
import { twoFactor } from 'better-auth/plugins';

/** How recent a sign-in must be to change how the account signs in. */
export const RECENT_SIGN_IN_SECONDS = 15 * 60;

/** Sign-ins that ask for the second step: everything email or a password can do. */
const ASKED = new Set(['/sign-in/email', '/sign-in/email-otp', '/magic-link/verify']);

/** Changes to how an account signs in, which need a recent sign-in. */
const RECENT = new Set([
  '/two-factor/enable',
  '/two-factor/disable',
  '/two-factor/generate-backup-codes',
  '/passkey/delete-passkey',
]);

/**
 * Better Auth's two-step endpoints that are never served: codes by email or
 * text as the second step (email is never one), and showing the app's secret
 * again once it is set up.
 */
const REFUSED = new Set([
  '/two-factor/send-otp',
  '/two-factor/verify-otp',
  '/two-factor/get-totp-uri',
]);

/**
 * Why this request may not go on, or null when it may: a refused endpoint, an
 * authenticator other than the app's, or a change without a recent sign-in.
 */
export async function secondStepRefusal(ctx: {
  path: string;
  body?: Record<string, unknown> | undefined;
}): Promise<APIError | null> {
  if (REFUSED.has(ctx.path) || (ctx.path === '/two-factor/enable' && ctx.body?.method === 'otp'))
    return new APIError('NOT_FOUND', { code: 'not_found', message: 'Not found.' });
  if (!RECENT.has(ctx.path)) return null;
  const session = await getSessionFromCtx(ctx as Parameters<typeof getSessionFromCtx>[0]);
  // Better Auth answers a request without a session itself.
  if (!session) return null;
  const age = Date.now() - new Date(session.session.createdAt).getTime();
  return age >= RECENT_SIGN_IN_SECONDS * 1000
    ? new APIError('FORBIDDEN', {
        code: 'SESSION_NOT_FRESH',
        message: 'For your safety, sign in again to change this.',
      })
    : null;
}

/** Better Auth's plugins for both, set up for the server at `publicUrl`. */
export function secondStepPlugins(publicUrl: string, loginPath: string) {
  const url = new URL(publicUrl);
  const steps = twoFactor({
    // The authenticator app lists the code under the server's address.
    issuer: url.host,
    // People who sign in without a password (a code, Google, Apple) turn it
    // on with a recent sign-in instead; a password is still asked for where
    // there is one.
    allowPasswordless: true,
    backupCodeOptions: { amount: 10, length: 10 },
  });
  const [ask] = steps.hooks.after;
  // Better Auth asks only after a password; here also after a code by email
  // and a sign-in link. A link is opened in the browser, so its answer is
  // the sign-in page's second step rather than Better Auth's JSON.
  steps.hooks.after = [{ ...ask!, matcher: (context) => ASKED.has(context.path ?? '') }];
  const link = {
    id: 'second-step-link',
    hooks: {
      after: [
        {
          matcher: (context) => context.path === '/magic-link/verify',
          handler: secondStepLink(loginPath),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
  // Each new passkey can give its device a key from its PRF output, which
  // opens the person's secret on that device (D201).
  const keys = passkey({
    rpID: url.hostname,
    rpName: url.host,
    origin: url.origin,
    // The passkey types do not name WebAuthn's PRF extension yet.
    registration: { extensions: { prf: {} } as Record<never, never> },
  });
  return [steps, link, keys] as [typeof steps, typeof link, typeof keys];
}

/** Sends a sign-in link that needs its second step to the sign-in page, which asks for it. */
function secondStepLink(loginPath: string) {
  return createAuthMiddleware(async (ctx) => {
    // What the last hook answered, as Better Auth's own JSON or its wrapper.
    const returned = ctx.context.returned as
      | { twoFactorRedirect?: unknown; _flag?: unknown; body?: { twoFactorRedirect?: unknown } }
      | undefined;
    const answer = returned?._flag === 'json' ? returned.body : returned;
    if (!answer || typeof answer !== 'object' || answer.twoFactorRedirect !== true) return;
    const next = typeof ctx.query?.callbackURL === 'string' ? ctx.query.callbackURL : '';
    const query = new URLSearchParams({ second_step: '1' });
    if (next.startsWith('/app/')) query.set('next', next);
    throw ctx.redirect(`${loginPath}?${query}`);
  });
}

/**
 * First sign-in links (D72): a link that signs a guest in, a person a hook
 * added for an address someone's assistant asked (`guest` on the account),
 * while they have no sign-in of their own (no password, no OpenID Connect
 * sign-in). The server mints one for an email it sends that person, so
 * opening the email opens what it is about. A link works once, for
 * `FIRST_SIGN_IN_SECONDS`, and only while the account is still such a guest:
 * once the person sets a password, signs in with the provider, adds a passkey
 * or turns on two-step sign-in, every link already sent stops working. Anyone else, such as someone brought over from
 * another system or whose provider sign-in was forgotten when the provider
 * changed, never gets one: they sign in as everyone does.
 *
 * Only a hash of the token is stored, as a Better Auth verification value, so
 * the database alone opens no link.
 */
import { idOf, type Id } from '@embassys/storage';
import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import type { BetterAuthPlugin } from 'better-auth';
import type { BetterAuthInstance as Auth } from './auth.ts';
import { holdValue } from './mobile.ts';

/** How long a first sign-in link works: a day (D225). */
export const FIRST_SIGN_IN_SECONDS = 24 * 60 * 60;
/** Where a link is opened, under Better Auth's base path. */
export const FIRST_SIGN_IN_PATH = '/first-sign-in';
const PREFIX = 'first-sign-in:';

interface Held {
  userId: Id<'user'>;
  returnTo: string;
}

/** A page of the app to come back to, or the home page: never another site. */
function appPath(value: string | undefined): string {
  return value && /^\/app(\/[\w./?=&%-]*)?$/.test(value) && !value.includes('//') ? value : '/app';
}

async function digest(token: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

/**
 * Whether this account signs in for itself: anyone but a guest with no
 * password or provider sign-in yet. Unknown accounts count as signing in.
 */
export async function hasSignIn(auth: Auth, userId: Id<'user'>): Promise<boolean> {
  const context = await auth.$context;
  return !(await waitingGuest(context, userId));
}

/**
 * The account, when it is a guest a hook added who has no sign-in of their
 * own yet: no password, provider sign-in, passkey or two-step sign-in (D192).
 */
async function waitingGuest<User extends object>(
  context: {
    internalAdapter: {
      findUserById(userId: string): Promise<User | null>;
      findAccounts(userId: string): Promise<unknown[]>;
    };
    adapter: {
      count(input: { model: string; where: { field: string; value: string }[] }): Promise<number>;
    };
  },
  userId: Id<'user'>,
): Promise<User | null> {
  const user = await context.internalAdapter.findUserById(userId);
  // Better Auth reads the `guest` and `twoFactorEnabled` fields of its users.
  const fields = user as { guest?: unknown; twoFactorEnabled?: unknown } | null;
  if (!user || fields?.guest !== true || fields.twoFactorEnabled === true) return null;
  if ((await context.internalAdapter.findAccounts(userId)).length > 0) return null;
  const passkeys = await context.adapter.count({
    model: 'passkey',
    where: [{ field: 'userId', value: userId }],
  });
  return passkeys > 0 ? null : user;
}

/**
 * A link that signs in as `userId` and opens `returnTo` (a page of the app),
 * or null unless the account is a guest with no sign-in of its own.
 */
export async function firstSignInLink(
  auth: Auth,
  userId: Id<'user'>,
  returnTo: string,
): Promise<string | null> {
  const context = await auth.$context;
  if (!(await waitingGuest(context, userId))) return null;
  const token = randomToken();
  await holdValue(
    auth,
    PREFIX + (await digest(token)),
    { userId, returnTo: appPath(returnTo) } satisfies Held,
    FIRST_SIGN_IN_SECONDS,
  );
  const url = new URL(
    `${context.options.basePath ?? '/api/auth'}${FIRST_SIGN_IN_PATH}`,
    context.baseURL,
  );
  url.searchParams.set('token', token);
  return url.toString();
}

/** Opens a first sign-in link: a session for its account, then its page; else the sign-in page. */
export function firstSignInPlugin(loginPath: string) {
  return {
    id: 'first-sign-in',
    endpoints: {
      firstSignIn: createAuthEndpoint(FIRST_SIGN_IN_PATH, { method: 'GET' }, async (ctx) => {
        const expired = () => {
          throw ctx.redirect(`${loginPath}?error=INVALID_TOKEN`);
        };
        const token = typeof ctx.query?.token === 'string' ? ctx.query.token : '';
        if (!token || token.length > 128) expired();
        const row = await ctx.context.internalAdapter.consumeVerificationValue(
          PREFIX + (await digest(token)),
        );
        if (!row || row.expiresAt <= new Date()) expired();
        const held = JSON.parse(row!.value) as Held;
        // A sign-in of its own since the link was sent retires the link, and
        // only a guest is ever signed in by one.
        const user = await waitingGuest(ctx.context, idOf('user', held.userId));
        if (!user) expired();
        const session = await ctx.context.internalAdapter.createSession(user!.id);
        if (!session) expired();
        await setSessionCookie(ctx, { session, user: user! });
        throw ctx.redirect(appPath(held.returnTo));
      }),
    },
  } satisfies BetterAuthPlugin;
}

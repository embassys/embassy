/**
 * The signed-in person's own account, in the client API's shapes: `GET`,
 * `PATCH` and `DELETE /v1/me` (`MeOut` and `MePatch` in `contracts/openapi.json`).
 */
import { AccountError, USERNAME_PATTERN, type Account, type ProfileChange } from '@embassys/auth';
import type { Context } from 'hono';
import * as z from 'zod';
import { ApiError, apiError } from '../api.ts';
import { parseBody } from '../errors.ts';
import { removeAccount } from '../people.ts';
import { userOf, type Env } from '../principal.ts';
import type { RouteModule } from '../services.ts';

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function isLocale(tag: string): boolean {
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

function isWebUrl(value: string): boolean {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** The client API's `MePatch`: unknown fields are refused. */
const mePatch = z.strictObject({
  display_name: z.string().min(1).max(120).nullish(),
  handle: z.string().regex(USERNAME_PATTERN).nullish(),
  avatar_url: z.string().max(2048).refine(isWebUrl, 'Give an http or https address').nullish(),
  public_profile: z.boolean().nullish(),
  require_own_agent_approval: z.boolean().nullish(),
  locale: z.string().max(16).refine(isLocale, 'Give a language tag such as en-GB').nullish(),
  timezone: z
    .string()
    .max(64)
    .refine(isTimeZone, 'Give a time zone name such as Europe/London')
    .nullish(),
});

/** The client API's `MeOut`. */
function meJson(account: Account) {
  return {
    id: account.id,
    handle: account.username ?? '',
    handle_confirmed: account.usernameConfirmed,
    email: account.email,
    display_name: account.name,
    avatar_url: account.image,
    public_profile: account.publicProfile,
    // Embassy's own: whether one's own assistants wait for approval (D150).
    require_own_agent_approval: account.requireOwnAgentApproval,
    status: 'active',
    locale: account.locale,
    timezone: account.timezone,
    email_verified: account.emailVerified,
    created_at: account.createdAt.toISOString(),
    // Embassy has no guest links yet (D22).
    guest: false,
  };
}

export const meRoutes: RouteModule = (app, { auth, storage, connections }) => {
  /** The signed-in person's account, or a 404 when it went. */
  async function current(c: Context<Env>): Promise<Account> {
    const account = await auth.accounts.find(userOf(c).userId);
    if (!account) throw new ApiError(404, 'user_not_found', 'your account could not be found');
    return account;
  }

  app.get('/v1/me', async (c) => c.json(meJson(await current(c))));

  app.patch('/v1/me', async (c) => {
    const account = await current(c);
    const patch = await parseBody(c, mePatch);
    // Null leaves a field as it is, except the picture, which it removes.
    const change: ProfileChange = {};
    if (patch.display_name != null) change.name = patch.display_name;
    if (patch.avatar_url !== undefined) change.image = patch.avatar_url;
    if (patch.public_profile != null) change.publicProfile = patch.public_profile;
    if (patch.require_own_agent_approval != null)
      change.requireOwnAgentApproval = patch.require_own_agent_approval;
    if (patch.locale != null) change.locale = patch.locale;
    if (patch.timezone != null) change.timezone = patch.timezone;
    if ('handle' in patch) {
      if (patch.handle == null) return apiError(c, 409, 'username_required', 'Choose a username');
      if (account.usernameConfirmed && patch.handle !== account.username)
        return apiError(c, 409, 'username_locked', 'Your published username cannot be changed');
      const free = await auth.accounts.usernameAvailable(account.id, patch.handle);
      if (!free) return apiError(c, 409, 'username_unavailable', 'That username is unavailable');
      change.username = patch.handle;
    }
    try {
      return c.json(meJson(await auth.accounts.updateProfile(account.id, change)));
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      if (error.reason === 'username_taken')
        return apiError(c, 409, 'username_unavailable', 'That username is unavailable');
      return apiError(c, 404, 'user_not_found', 'your account could not be found');
    }
  });

  // The account is deleted at once, as the admin page does (D31). The answer
  // is the client API's, for compatibility with the Embassys apps (docs/compatibility.md).
  app.delete('/v1/me', async (c) => {
    const account = await current(c);
    if (account.role === 'admin' && (await auth.accounts.countAdmins()) <= 1)
      return apiError(
        c,
        409,
        'last_admin',
        'Make someone else an admin of this server before you delete your account',
      );
    await removeAccount(auth, storage, connections, account);
    return c.json({ status: 'pending_deletion', message: 'your account is being deleted' }, 202);
  });
};

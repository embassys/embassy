/**
 * A changed or reset password ends what the account gave its assistants
 * (D227): every refresh token goes, and the server is told which assistants
 * held one or were allowed, so it refuses their access tokens from before
 * (`AssistantCutoff.authorizedAfter`, checked on every `/mcp` request). The
 * consents stay: an assistant signs in again and works as before.
 */
import type { Id } from '@embassys/storage';
import { createAuthMiddleware } from 'better-auth/api';

/**
 * Told once a person's password changed or was reset (D227), with the
 * assistants they let in and when: their tokens from before then must stop.
 */
export type PasswordChanged = (
  userId: Id<'user'>,
  clientIds: readonly string[],
  at: Date,
) => Promise<void>;

/** The part of Better Auth's database adapter this needs. */
interface Adapter {
  findMany<T>(input: {
    model: string;
    where: { field: string; value: string | string[]; operator?: 'in' }[];
  }): Promise<T[]>;
  deleteMany(input: {
    model: string;
    where: { field: string; value: string | string[]; operator?: 'in' }[];
  }): Promise<number>;
}

/**
 * Deletes every OAuth token the account holds, and tells `changed` which
 * assistants it let in. Deleted rather than marked revoked: Better Auth
 * takes a revoked refresh token coming back as a stolen one and deletes the
 * assistant's tokens again, which would end the new sign-in too.
 */
export async function endAssistantGrants(
  adapter: Adapter,
  userId: string,
  changed: PasswordChanged | undefined,
): Promise<void> {
  const at = new Date();
  const mine = [{ field: 'userId', value: userId }];
  const [refreshTokens, accessTokens, consents] = await Promise.all([
    adapter.findMany<{ clientId: string }>({ model: 'oauthRefreshToken', where: mine }),
    adapter.findMany<{ clientId: string }>({ model: 'oauthAccessToken', where: mine }),
    adapter.findMany<{ clientId: string }>({ model: 'oauthConsent', where: mine }),
  ]);
  // Access tokens first: a stored one may name its refresh token.
  await adapter.deleteMany({ model: 'oauthAccessToken', where: mine });
  await adapter.deleteMany({ model: 'oauthRefreshToken', where: mine });
  const clientIds = new Set(
    [...refreshTokens, ...accessTokens, ...consents].map((row) => row.clientId),
  );
  await changed?.(userId as Id<'user'>, [...clientIds], at);
}

/**
 * Better Auth's hook after `/change-password`: once it succeeded, the
 * account's assistants' grants end (D227). A reset ends them through
 * `emailAndPassword.onPasswordReset`, which both of Better Auth's resets call.
 */
export function afterPasswordChange(changed: PasswordChanged | undefined) {
  return createAuthMiddleware(async (ctx) => {
    if (ctx.path !== '/change-password') return;
    // What the endpoint answered, as Better Auth's own JSON or its wrapper.
    const returned = ctx.context.returned as
      | { user?: { id?: unknown }; _flag?: unknown; body?: { user?: { id?: unknown } } }
      | undefined;
    if (!returned || returned instanceof Error) return;
    const answer = returned._flag === 'json' ? returned.body : returned;
    const userId = answer?.user?.id;
    if (typeof userId !== 'string') return;
    await endAssistantGrants(ctx.context.adapter as unknown as Adapter, userId, changed);
  });
}

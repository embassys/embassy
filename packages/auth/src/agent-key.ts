/**
 * Carries each assistant's key (D198) in the tokens this server issues it:
 * the access token's `agent_key` claim, and the refresh token after its
 * random part. Neither is stored where the key could be read: the access
 * token is a JWT the server keeps no copy of, and the refresh token is kept as
 * a hash of the whole of it. A refresh hands the key it carried to the server
 * (`IssueAgentKey`), which carries the same one on or makes a new one.
 */
import { tryGetCurrentAuthEndpointContext } from '@better-auth/core/context';
import type { OAuthProviderExtension } from '@better-auth/oauth-provider';
import type { Id } from '@embassys/storage';
import { generateRandomString } from 'better-auth/crypto';

/** The access token claim that carries the assistant's sealed key. */
export const AGENT_KEY_CLAIM = 'agent_key';

/** Better Auth's own refresh token: 32 random letters, before the key. */
const RANDOM_LENGTH = 32;

/**
 * The sealed key for tokens being issued to an assistant: the one `previous`
 * carried, when it opens for this person and assistant, else a new one.
 * `code` is the authorization code being exchanged, for a sign-in (D201).
 */
export type IssueAgentKey = (
  owner: { userId: Id<'user'>; clientId: string },
  previous: string | null,
  code: string | null,
) => Promise<string>;

/** What the tokens being refreshed carried, from the token request. */
function carriedIn(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const { grant_type, refresh_token } = body as Record<string, unknown>;
  if (grant_type !== 'refresh_token' || typeof refresh_token !== 'string') return null;
  return refresh_token.length > RANDOM_LENGTH ? refresh_token.slice(RANDOM_LENGTH) : null;
}

/** The authorization code a sign-in exchanges, from the token request. */
function codeIn(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const { grant_type, code } = body as Record<string, unknown>;
  return grant_type === 'authorization_code' && typeof code === 'string' ? code : null;
}

/** The OAuth provider's options that put the key in both tokens. */
export function agentKeyTokens(issue: IssueAgentKey): {
  extensions: OAuthProviderExtension[];
  generateRefreshToken: () => Promise<string>;
} {
  // One key per token request, shared by the access and the refresh token.
  const issued = new WeakMap<object, Promise<string>>();
  return {
    extensions: [
      {
        claims: {
          accessToken: async ({ ctx, user, client, grantType }) => {
            // Not for a machine's own token, nor when introspection re-derives claims.
            if (!user || !grantType) return {};
            let key = issued.get(ctx);
            if (!key) {
              key = issue(
                { userId: user.id as Id<'user'>, clientId: client.clientId },
                carriedIn(ctx.body),
                codeIn(ctx.body),
              );
              issued.set(ctx, key);
            }
            return { [AGENT_KEY_CLAIM]: await key };
          },
        },
      },
    ],
    generateRefreshToken: async () => {
      const random = generateRandomString(RANDOM_LENGTH, 'A-Z', 'a-z');
      const ctx = tryGetCurrentAuthEndpointContext();
      const key = ctx ? issued.get(ctx) : undefined;
      return key ? random + (await key) : random;
    },
  };
}

/**
 * Protects `/mcp` with access tokens this server issued.
 *
 * Better Auth's `requireMcpAuth` fetches the JWKS over HTTP from the server's
 * own URL, which a Cloudflare Worker cannot do to itself. This verifier reads
 * the keys in-process instead and otherwise matches it: same issuer and
 * audience checks, same RFC 9728 challenge. DPoP-bound tokens are refused;
 * Claude and ChatGPT send bearer tokens.
 */
import { parseId, type Id } from '@embassys/storage';
import { createResourceServerChallenge } from '@better-auth/oauth-provider';
import { APIError } from 'better-auth/api';
import { verifyJwsAccessToken } from 'better-auth/oauth2';
import { errors, type JWTPayload } from 'jose';
import { AGENT_KEY_CLAIM } from './agent-key.ts';
import { issuer as issuerOf, mcpResource, type BetterAuthInstance as Auth } from './auth.ts';

/** Who an MCP request acts for, from a verified access token. */
export interface McpPrincipal {
  /** The signed-in owner who authorized the client. */
  userId: Id<'user'>;
  /** The OAuth client acting for them. */
  clientId: string;
  scopes: string[];
  claims: JWTPayload;
  /** The assistant's sealed key the token carries (D198), or null for a token from before. */
  agentKey: string | null;
  /**
   * Set when the owner disconnected this assistant and the token was issued
   * since: the host signed in again. It may connect, but must not act.
   */
  disconnected: boolean;
}

/** When an owner disconnected an assistant, or since when its tokens work (again). */
export interface AssistantCutoff {
  revokedAt: Date | null;
  /** Tokens from before are refused: allowed again since, or the password changed (D227). */
  authorizedAfter: Date | null;
}

export interface McpAuthOptions {
  /** The assistant's cutoffs, or null when its owner never disconnected it. */
  cutoff?: (userId: Id<'user'>, clientId: string) => Promise<AssistantCutoff | null>;
  /**
   * Whether the account a token acts for still exists: a deleted account's
   * tokens are refused at once, not when they expire. Left out, every account does.
   */
  exists?: (userId: Id<'user'>) => Promise<boolean>;
}

function challenge(error: unknown, resource: string): Response {
  const built = createResourceServerChallenge(error, resource);
  if (!built) throw error;
  const headers = new Headers(built.headers);
  headers.set('content-type', 'application/json');
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: built.message }, id: null }),
    {
      status: built.statusCode,
      headers,
    },
  );
}

function unauthorized(message: string, error?: string): APIError {
  return new APIError(
    'UNAUTHORIZED',
    error ? { message, error, error_description: message } : { message },
  );
}

/** Seconds since the epoch, rounded up, as a token's `iat` compares with it. */
function seconds(time: Date): number {
  return Math.ceil(time.getTime() / 1000);
}

/** Checks assistants' access tokens for `/mcp` (D118). */
export interface McpTokenVerifier {
  /** The protected resource, `<address>/mcp`. */
  readonly resource: string;
  readonly issuer: string;
  /** Runs `handler` for a valid token; otherwise answers with the OAuth challenge. */
  protect(
    handler: (request: Request, principal: McpPrincipal) => Promise<Response>,
  ): (request: Request) => Promise<Response>;
}

export function createMcpAuth(
  auth: Auth,
  publicUrl: string,
  options: McpAuthOptions = {},
  jwksFetch?: () => Promise<{ keys: JsonWebKey[] }>,
): McpTokenVerifier {
  const resource = mcpResource(publicUrl);
  const issuer = issuerOf(publicUrl);
  // Stable key so the verifier caches the key set like it caches a JWKS URL.
  const jwksCacheKey = {};

  async function verify(request: Request): Promise<McpPrincipal> {
    const match = /^Bearer[ ]+([A-Za-z0-9\-._~+/]+=*)$/i.exec(
      request.headers.get('authorization') ?? '',
    );
    if (!match) throw unauthorized('missing authorization header');
    let claims: JWTPayload;
    try {
      claims = await verifyJwsAccessToken(match[1]!, {
        jwksFetch: jwksFetch ?? (() => auth.api.getJwks()),
        jwksCacheKey,
        verifyOptions: { issuer, audience: resource },
      });
    } catch (error) {
      if (error instanceof errors.JWTExpired) throw unauthorized('token expired', 'invalid_token');
      if (error instanceof errors.JOSEError || error instanceof TypeError) {
        throw unauthorized('invalid access token', 'invalid_token');
      }
      throw error;
    }
    if (claims.cnf)
      throw unauthorized('DPoP-bound access tokens are not supported', 'invalid_token');
    const clientId = typeof claims.azp === 'string' ? claims.azp : claims.client_id;
    const userId = parseId('user', claims.sub);
    if (!userId || typeof clientId !== 'string') {
      throw unauthorized('access token has no subject or client', 'invalid_token');
    }
    const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ').filter(Boolean) : [];
    // A deleted account's assistants are refused at once, not when their tokens expire.
    if (options.exists && !(await options.exists(userId)))
      throw unauthorized('This account no longer exists.', 'invalid_token');
    // A token from before a disconnect stays dead
    // whatever the owner does next; one issued since is the host signing in
    // again, which connects to say how to allow it again.
    const cutoff = await options.cutoff?.(userId, clientId);
    const issued = typeof claims.iat === 'number' ? claims.iat : 0;
    let disconnected = false;
    if (cutoff?.revokedAt) {
      if (issued < seconds(cutoff.revokedAt))
        throw unauthorized(
          'This assistant was disconnected. Start a fresh sign-in in your assistant.',
          'invalid_token',
        );
      disconnected = true;
    } else if (cutoff?.authorizedAfter && issued < seconds(cutoff.authorizedAfter)) {
      // Allowed again since, or the password changed (D227).
      throw unauthorized(
        'This sign-in has ended. Start a fresh sign-in in your assistant.',
        'invalid_token',
      );
    }
    const agentKey = typeof claims[AGENT_KEY_CLAIM] === 'string' ? claims[AGENT_KEY_CLAIM] : null;
    return { userId, clientId, scopes, claims, agentKey, disconnected };
  }

  return {
    resource,
    issuer,
    /** Runs `handler` for a valid token; otherwise answers with the OAuth challenge. */
    protect(handler: (request: Request, principal: McpPrincipal) => Promise<Response>) {
      return async (request: Request): Promise<Response> => {
        let principal: McpPrincipal;
        try {
          principal = await verify(request);
        } catch (error) {
          return challenge(error, resource);
        }
        return handler(request, principal);
      };
    },
  };
}

/**
 * The OAuth 2.0 authorization code flow with PKCE as most providers run it,
 * so a connector names its endpoints and scopes instead of writing the token
 * exchange: `oauth2Auth({...})` is an `OAuthConnectorAuth`.
 */
import * as z from 'zod';
import type {
  AccessPage,
  AccountIdentity,
  AuthorizeInput,
  AuthTraits,
  OAuthConnectorAuth,
  OAuthTokens,
} from './connector.ts';
import { ConnectorError } from './errors.ts';
import { connectorHttp, type Fetch, type HttpClient, type MapError } from './http.ts';
import type { KindId } from './kinds.ts';

/** A provider's OAuth client, from the connector's settings. */
export interface OAuthClient {
  id: string;
  secret: string;
}

export interface OAuth2Config<Settings> extends AuthTraits {
  /** The provider's consent page, or one the settings name (a deployment's page in front of it). */
  authorizeUrl: string | ((settings: Settings) => string);
  /** The token endpoint, for the code exchange and refreshing, or one the settings name (a directory's own). */
  tokenUrl: string | ((settings: Settings) => string);
  /** RFC 7009 revocation, posted `token=<refresh or access token>`; left out, nothing is revoked. */
  revokeUrl?: string;
  /** Where an owner removes the app's access at the provider, when it has no revocation. */
  accessPages?: AccessPage[];
  /** The OAuth client the admin set up. */
  client(settings: Settings): OAuthClient;
  /**
   * How the client authenticates at the token endpoint: in the form
   * (`client_secret_post`, the default) or as HTTP Basic (`client_secret_basic`).
   */
  clientAuth?: 'post' | 'basic';
  /**
   * The scopes to ask for these kinds of data; with the settings when the
   * consent page is made, so a setting can add a scope (Google's Gmail
   * changes, D261). Without them, the scopes every server asks for.
   */
  scopes(kinds: KindId[], settings?: Settings): string[];
  /**
   * What separates scopes in the consent page's `scope` and the token
   * response's: a space, as OAuth says (the default), or the comma Todoist takes.
   */
  scopeSeparator?: ' ' | ',';
  /** Further query parameters for the consent page, after the standard ones. */
  extraParams?: Record<string, string> | ((settings: Settings) => Record<string, string>);
  /**
   * Further form fields for a refresh, such as the `scope` Microsoft asks for
   * there; the standard `grant_type` and `refresh_token` come first.
   */
  refreshParams?: Record<string, string>;
  /** Who the account is, read with its new token (a userinfo endpoint, say). */
  identify(http: HttpClient): Promise<AccountIdentity>;
  /** Refuses consent that lacks what the kinds asked for need; a reason, or null. */
  checkScopes?(scopes: string[], kinds: KindId[]): string | null;
  /** How the provider's errors read, for its token and identity calls. */
  mapError?: MapError;
  /**
   * The token response in OAuth 2's own fields (`access_token`, `refresh_token`,
   * `expires_in`, `scope`), for a provider that puts them elsewhere; left out, it is read as it is.
   */
  tokenResponse?: (raw: unknown) => unknown;
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

function tokens(raw: unknown, now: number, separator: string): OAuthTokens {
  const parsed = tokenResponse.safeParse(raw);
  if (!parsed.success) throw new ConnectorError('invalid_response', 'token response');
  const body = parsed.data;
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresAt: body.expires_in === undefined ? null : new Date(now + body.expires_in * 1000),
    scopes: body.scope
      ? body.scope
          .split(separator)
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  };
}

/**
 * The authorization code flow with PKCE (S256) and a refresh token, calling
 * the provider within the SDK's limits (`connectorHttp`). The consent page
 * gets `client_id`, `redirect_uri`, `response_type=code`, `scope`, `state` and
 * the PKCE challenge, then `extraParams`.
 */
export function oauth2Auth<Settings>(config: OAuth2Config<Settings>): OAuthConnectorAuth<Settings> {
  const http = (fetch: Fetch) => connectorHttp({ fetch, mapError: config.mapError });

  async function token(
    settings: Settings,
    fetch: Fetch,
    values: Record<string, string>,
    now: Date | undefined,
  ): Promise<OAuthTokens> {
    const client = config.client(settings);
    const basic = config.clientAuth === 'basic';
    const url = typeof config.tokenUrl === 'function' ? config.tokenUrl(settings) : config.tokenUrl;
    const raw = await http(fetch).json(url, {
      method: 'POST',
      form: basic ? values : { ...values, client_id: client.id, client_secret: client.secret },
      ...(basic
        ? {
            headers: {
              authorization: `Basic ${btoa(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`)}`,
            },
          }
        : {}),
    });
    return tokens(
      config.tokenResponse ? config.tokenResponse(raw) : raw,
      (now ?? new Date()).getTime(),
      config.scopeSeparator ?? ' ',
    );
  }

  return {
    type: 'oauth2',
    ...(config.answersAtOnce !== undefined ? { answersAtOnce: config.answersAtOnce } : {}),
    ...(config.canHold !== undefined ? { canHold: config.canHold } : {}),
    ...(config.accessPages ? { accessPages: config.accessPages } : {}),
    scopes: (kinds) => config.scopes(kinds),

    authorizeUrl({ settings, redirectUri, state, codeChallenge, kinds }: AuthorizeInput<Settings>) {
      const base =
        typeof config.authorizeUrl === 'function'
          ? config.authorizeUrl(settings)
          : config.authorizeUrl;
      const extra =
        typeof config.extraParams === 'function'
          ? config.extraParams(settings)
          : (config.extraParams ?? {});
      const url = new URL(base);
      // The connector's own parameters first: none replaces one of OAuth's.
      url.search = new URLSearchParams({
        ...extra,
        client_id: config.client(settings).id,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: config.scopes(kinds, settings).join(config.scopeSeparator ?? ' '),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      }).toString();
      return url.toString();
    },

    exchange: ({ settings, redirectUri, code, codeVerifier, now }, fetch) =>
      token(
        settings,
        fetch,
        {
          grant_type: 'authorization_code',
          code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri,
        },
        now,
      ),

    refresh: ({ settings, refreshToken, now }, fetch) =>
      token(
        settings,
        fetch,
        { grant_type: 'refresh_token', refresh_token: refreshToken, ...config.refreshParams },
        now,
      ),

    identify: ({ accessToken }, fetch) => config.identify(http(fetch).withBearer(accessToken)),

    ...(config.checkScopes
      ? { checkScopes: (scopes: string[], kinds: KindId[]) => config.checkScopes!(scopes, kinds) }
      : {}),

    ...(config.revokeUrl
      ? {
          async revoke({ token: value }: { token: string }, fetch: Fetch) {
            await http(fetch)
              .json(config.revokeUrl!, { method: 'POST', form: { token: value } })
              .catch((error: unknown) => {
                // An already revoked or expired token is the outcome we wanted.
                if (error instanceof ConnectorError && error.reason === 'upstream_error') return;
                throw error;
              });
          },
        }
      : {}),
  };
}

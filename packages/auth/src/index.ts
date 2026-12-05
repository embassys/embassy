/**
 * Sign-in and the server's own OAuth 2.1 authorization server, with Better
 * Auth kept inside (D118): the server uses `createAuth` and its `Accounts`,
 * `Sessions` and `McpTokenVerifier`.
 */
export {
  AUTH_BASE_PATH,
  CONSENT_PATH,
  DEFAULT_SIGNING_ALGORITHM,
  LOGIN_PATH,
  MAGIC_LINK_SECONDS,
  MCP_PATH,
  MIN_PASSWORD_LENGTH,
  RESET_PASSWORD_PATH,
  approvalRefusal,
  issuer,
  mcpResource,
  type AssistantAccess,
  type AuthOptions,
  type AuthPages,
  type TokenSigner,
  type TokenSigningAlgorithm,
  type TokenSigningKey,
} from './auth.ts';
export {
  ASSISTANT_HOST,
  DEFAULT_TRUSTED_ASSISTANTS,
  trustedAssistant,
} from './assistant-discovery.ts';
export {
  EMAIL_CODE_ALPHABET,
  EMAIL_CODE_LENGTH,
  EMAIL_CODE_SECONDS,
  PWNED_RANGE_URL,
  breachedPasswordCheck,
  emailCode,
  normalizeEmailCode,
  type BeforeSignUp,
  type CheckPassword,
  type EmailCodePurpose,
  type EmailSignIn,
  type SignUpMethod,
} from './email-sign-in.ts';
export { AGENT_KEY_CLAIM, type IssueAgentKey } from './agent-key.ts';
export { FIRST_SIGN_IN_PATH, FIRST_SIGN_IN_SECONDS } from './first-sign-in.ts';
export {
  type AssistantCutoff,
  type McpAuthOptions,
  type McpPrincipal,
  type McpTokenVerifier,
} from './mcp-token.ts';
export { platformFetchClientMetadata, type ClientMetadataFetch } from './metadata-fetch.ts';
export { MOBILE_SESSION_SECONDS, WEB_SESSION_SECONDS } from './mobile.ts';
export { usernameFor } from './names.ts';
export {
  DEFAULT_OIDC_SCOPES,
  OIDC_PROVIDER_ID,
  discoverOidc,
  discoveryUrl,
  oidcProfile,
  oidcScopes,
  type OidcDiscovery,
  type OidcOptions,
  type OidcSettings,
  type OidcSignUp,
  type ProviderPerson,
  type ProviderSignIn,
} from './oidc.ts';
export { appleNonceHash, type AppleSignInResult, type AppleTokenSignIn } from './apple-native.ts';
export {
  APPLE_ORIGIN,
  SOCIAL_LABELS,
  SOCIAL_PROVIDERS,
  appleClientSecret,
  appleProblem,
  appleShapeProblem,
  type AppleSignIn,
  type GoogleSignIn,
  type SocialOptions,
  type SocialProviderId,
  type SocialSignIns,
} from './social.ts';
export {
  createAuth,
  signedOAuthQuery,
  type ClientInfo,
  type EmbassyAuth,
  type SessionUser,
  type Sessions,
} from './service.ts';
export {
  AccountError,
  RESET_LINK_SECONDS,
  STAND_IN_DOMAIN,
  SYSTEM_USERNAMES,
  USERNAME_PATTERN,
  isStandIn,
  passwordProblem,
  type Account,
  type Accounts,
  type AssistantConsent,
  type ProfileChange,
  type Reserved,
  type Role,
} from './users.ts';

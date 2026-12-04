// What a deployment builds a server with, and what its adapter serves it through.
export { createEmbassy } from './app.ts';
export type {
  AuditOptions,
  Embassy,
  EmbassyHooks,
  EmbassyOptions,
  HookContext,
  JobsReport,
  McpOptions,
  PlatformOptions,
  RoutesContext,
  ScaleOptions,
  SecurityOptions,
  SignOut,
  SignUp,
  TimingOptions,
  UnknownEmail,
} from './embassy.ts';
// Its options from the environment, and fixed settings (D66).
export { embassyOptionsFromEnv, type EnvOptions } from './env.ts';
export { settingsFromEnv, type EmbassySettings } from './headless.ts';
// Where the admin page's Update now button goes (D179).
export { copyUpdate, githubRepository, type UpdateLink } from './update-link.ts';
// The phone apps, central and identifiers a deployment may name (D112).
export {
  EMBASSYS_APPS,
  EMBASSYS_CENTRAL_URL,
  type Central,
  type Clients,
  type MobileApp,
} from './clients.ts';
// The connectors a server offers (D109): today's set, and what a plugin is.
export { defaultConnectors } from './connectors.ts';
export type {
  AnyConnectorPlugin,
  ClientContractNames,
  ConnectorPlugin,
  SetupGuide,
} from '@embassys/connector-sdk';
export {
  READY_TIMEOUT_MS,
  serveEmbassy,
  STARTED_WAIT_MS,
  StartProblem,
  type EmbassyHandler,
  type RequestContext,
  type WaitUntil,
} from './serve.ts';
// What `embassy.fetch` was given with a request, read from a Hono context's `env`.
export { requestContextOf } from './request-context.ts';
// Webhooks to public addresses only, for `postWebhook` (`@embassys/runtime-node`).
export {
  BlockedAddress,
  CallbackError,
  callbackUrl,
  isPublicAddress,
  privateHost,
  MAX_RESPONSE_BYTES,
  TIMEOUT_MS,
  type PostWebhook,
} from './webhooks.ts';
// Pausing a service while the server runs (D77).
export {
  PAUSED_REFRESH_MS,
  pausedServices,
  pauseService,
  resumeService,
  type PausedService,
  type PausedServices,
} from './paused.ts';
// What a deployment's own sign-in with the provider gives (`hooks.signIn`, D81).
export type { ProviderPerson, ProviderSignIn } from '@embassys/auth';
export type { ManagedSigningKey, Signer, SigningAlgorithm, SigningPurpose } from '@embassys/core';
// What a deployment may watch (D78) and where the server logs (D97).
export type { Observe, ObservedEvent } from './observe.ts';
export type { Log, LogFields } from './log.ts';
// The 429 every refusal at the edge answers, for a deployment's own routes (`hooks.routes`).
export { rateLimitedResponse } from './api.ts';

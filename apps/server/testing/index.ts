/**
 * `@embassys/server/testing`: what a deployment's tests of its own server use,
 * as the server's own tests do. None of it needs a test framework.
 */
// The flow an assistant follows against a running server, and the check every adapter passes.
export {
  fetchWithEdgeRetry,
  isTransientWorkerNotFound,
  smoke,
  type SmokeOptions,
  type SmokeResult,
  type SmokeSetup,
  type SmokeSignIn,
} from './smoke.ts';
export { adapterSmoke, type AdapterSmokeOptions } from './adapter.ts';
// A browser over `embassy.app`, a server set up by its first admin, and the calls an app and an assistant make.
export {
  ADMIN,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  phoneSession,
  SECRET,
  setUp,
  toolCall,
} from './browser.ts';

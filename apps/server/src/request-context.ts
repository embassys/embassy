/**
 * What the platform says about one request, beside the request itself:
 * `embassy.fetch` takes it from the adapter and hands the server's app the
 * part the app reads (the client's address) as its Hono environment.
 */

/** Keeps the instance running after the response until the promise settles. */
export type WaitUntil = (promise: Promise<unknown>) => void;

export interface RequestContext {
  /**
   * The client's address as the platform reports it, for rate limits; null
   * when it reports none. Left out, `platform.clientIp` reads it
   * from the request.
   */
  clientIp?: string | null | undefined;
  /** Keeps the instance running after the response; left out, that work runs without the platform waiting for it. */
  waitUntil?: WaitUntil | undefined;
}

const KEY = Symbol.for('embassy.request');

/** The Hono environment that carries a request's context into the server's app. */
export function requestEnv(context: RequestContext): Record<symbol, RequestContext> {
  return { [KEY]: context };
}

/** The context `embassy.fetch` passed with a request, if it did. */
export function requestContextOf(env: unknown): RequestContext | undefined {
  if (typeof env !== 'object' || env === null) return undefined;
  return (env as Record<symbol, RequestContext | undefined>)[KEY];
}

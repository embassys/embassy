import { serveEmbassy, type Embassy } from '@embassys/server';

/** What this function uses of the context Netlify passes to every request. */
export interface NetlifyContext {
  /** The client's address, as Netlify's edge saw it. */
  ip?: string | undefined;
  /** Keeps the function running after the response until the promise settles. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

export interface NetlifyHandlerOptions {
  /** Starts the server; called on the first request, and again after a failed start. */
  start: () => Promise<Embassy>;
  /** Extra time to keep the function running after each response, in milliseconds. */
  lingerMs?: number;
}

export type NetlifyHandler = (request: Request, context?: NetlifyContext) => Promise<Response>;

/**
 * A Netlify function serving a server. It is started once and reused
 * for every later request to the same instance.
 */
export function netlifyHandler({ start, lingerMs = 0 }: NetlifyHandlerOptions): NetlifyHandler {
  const serve = serveEmbassy(start);
  const linger = () => new Promise((resolve) => setTimeout(resolve, lingerMs));

  return (request, context = {}) =>
    serve(request, {
      clientIp: context.ip ?? null,
      waitUntil: (promise) => context.waitUntil?.(Promise.all([promise, linger()])),
    });
}

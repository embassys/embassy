/**
 * Serving a server from Node's HTTP server: the Docker image's server, the
 * AWS Lambda Web Function and Vercel's function.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { serveEmbassy, type Embassy, type WaitUntil } from '@embassys/server';
import { clientIp as proxiedClientIp } from './client-ip.ts';

export interface NodeHandlerOptions {
  /** Starts the server; called on the first request, and again after a failed start. */
  start: () => Promise<Embassy>;
  /**
   * Keeps the process running after a response until the promise settles.
   * Left out, the process is taken to keep running anyway, and the work's
   * errors are logged.
   */
  waitUntil?: WaitUntil | undefined;
  /**
   * The client's address, from the request and the address of the
   * connection it came in on. Left out, the connection's address, or behind
   * a proxy on a private address the one that proxy added (`clientIp`).
   */
  clientIp?: ((request: Request, peer: string | undefined) => string | null) | undefined;
}

export type NodeHandler = (incoming: IncomingMessage, outgoing: ServerResponse) => Promise<void>;

/** Work after a response in a process that keeps running: only its errors need logging. */
const logErrors: WaitUntil = (promise) =>
  void promise.catch((error: unknown) => console.error('after response', error));

/**
 * Serves a server to Node's HTTP server. It is started once and reused
 * for every later request.
 */
export function nodeHandler({
  start,
  waitUntil = logErrors,
  clientIp = (request, peer) => proxiedClientIp(peer, request.headers.get('x-forwarded-for')),
}: NodeHandlerOptions): NodeHandler {
  const serve = serveEmbassy(start);
  const listener = getRequestListener((request, { incoming }) =>
    serve(request, { clientIp: clientIp(request, incoming.socket.remoteAddress), waitUntil }),
  );

  return (incoming, outgoing) => {
    // The platform ends TLS in front of the server and says so in this header;
    // without it the server would see http:// addresses.
    const { host } = incoming.headers;
    if (
      incoming.headers['x-forwarded-proto'] === 'https' &&
      host &&
      incoming.url?.startsWith('/')
    ) {
      incoming.url = `https://${host}${incoming.url}`;
    }
    return listener(incoming, outgoing);
  };
}

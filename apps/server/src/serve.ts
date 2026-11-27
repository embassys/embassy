/**
 * Serving a server from an instance: start it on the first request, reuse it
 * for later ones, and show a failed start to whoever opens the address. Every
 * adapter serves through this, each passing what its platform says about a
 * request (the client's address, a way to keep running after the response).
 */
import { KeyringError } from '@embassys/core';
import type { Embassy } from './embassy.ts';
import type { RequestContext, WaitUntil } from './request-context.ts';
import { StartProblem } from './start-problem.ts';
import { SOFTWARE_VERSION } from './version.ts';

export { StartProblem };
export type { RequestContext, WaitUntil };

/** What a visitor sees about a failed start: a setting to fix, or nothing more. */
function publicStartMessage(error: unknown): string {
  if (error instanceof StartProblem || error instanceof KeyringError) return error.message;
  return "Something it needs (such as its database) could not be reached or set up. The server's log has the reason.";
}

/** Logs a failed start in full, for the operator and the log alarms. */
function logStartError(error: unknown): void {
  console.error('cannot start', error instanceof Error ? error.message : String(error));
}

/** The page every request gets while the server cannot start. */
function cannotStartResponse(error: unknown): Response {
  return new Response(`This server cannot start.\n\n${publicStartMessage(error)}\n`, {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * `/health`: the process is up and serving, its liveness. It never waits for
 * the server (its database, its migrations), so a slow or failed start or a
 * database blip never has the platform restart the process; `/started` and
 * `/ready` (below) say whether it can serve.
 */
export function healthResponse(): Response {
  return Response.json(
    { status: 'ok', version: SOFTWARE_VERSION },
    { headers: { 'cache-control': 'no-store' } },
  );
}

/** How long `/started` and `/ready` wait for a start under way before saying it is not done. */
export const STARTED_WAIT_MS = 5_000;
/** How long `/ready`'s database read may take. */
export const READY_TIMEOUT_MS = 2_000;

type Probe = 'health' | 'started' | 'ready';

function probeOf(request: Request): Probe | null {
  try {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/health') return 'health';
    if (path === '/started') return 'started';
    if (path === '/ready') return 'ready';
  } catch {
    // Not a URL a probe uses.
  }
  return null;
}

/** Settles with `promise`, or rejects with `timeout` after `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function probeResponse(status: number, body: Record<string, string>): Response {
  return Response.json(
    { ...body, version: SOFTWARE_VERSION },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

/**
 * `/started` and `/ready` (D247), for a platform's routing and deployment
 * checks, where `/health` stays the process's liveness. `/started` answers 200
 * once this instance's start has finished, 503 while it is under way
 * (`starting`, after waiting at most `STARTED_WAIT_MS`) or when it failed
 * (`cannot_start`), so an instance whose start failed is not taken for a
 * working one; a database that goes away later does not change it. `/ready`
 * also reads one row within `READY_TIMEOUT_MS` (`database_unreachable` when it
 * cannot), and never calls a provider or central. Both start the server as
 * `/health` does.
 */
async function probe(
  kind: 'started' | 'ready',
  embassy: () => Promise<Embassy>,
  context: RequestContext,
): Promise<Response> {
  const starting = embassy();
  context.waitUntil?.(starting.catch(() => {}));
  let current: Embassy;
  try {
    current = await within(starting, STARTED_WAIT_MS);
  } catch (error) {
    const late = error instanceof Error && error.message === 'timeout';
    return probeResponse(503, { status: late ? 'starting' : 'cannot_start' });
  }
  if (kind === 'started' || !current.ready) return probeResponse(200, { status: kind });
  try {
    await within(current.ready(), READY_TIMEOUT_MS);
  } catch {
    return probeResponse(503, { status: 'database_unreachable' });
  }
  return probeResponse(200, { status: 'ready' });
}

/** A server behind `serveEmbassy`: answers a request, given what its platform says about it. */
export interface EmbassyHandler {
  (request: Request, context?: RequestContext): Promise<Response>;
  /** The server, started if it was not; for a platform's scheduler (`runJobs`). Rejects when the start fails. */
  embassy(): Promise<Embassy>;
}

/**
 * Returns a handler for the server that `start` builds. `start` is called on
 * the first request (`/health` included, in the background), and again after
 * a failed start. After each response the handler keeps the instance running
 * (`context.waitUntil`) until the server's work beside it is done.
 */
export function serveEmbassy(start: () => Promise<Embassy>): EmbassyHandler {
  let started: Promise<Embassy> | null = null;

  function embassy(): Promise<Embassy> {
    if (!started) {
      const starting = start();
      // A failed start (for example a missing secret) is logged once and retried on the next request.
      starting.catch((error: unknown) => {
        logStartError(error);
        if (started === starting) started = null;
      });
      started = starting;
    }
    return started;
  }

  const handler = async (request: Request, context: RequestContext = {}): Promise<Response> => {
    const kind = probeOf(request);
    if (kind === 'health') {
      // Starts the server in the background, so the first real request finds it ready.
      const starting = embassy().catch(() => {});
      context.waitUntil?.(starting);
      return healthResponse();
    }
    if (kind) return probe(kind, embassy, context);
    let current: Embassy;
    try {
      current = await embassy();
    } catch (error) {
      return cannotStartResponse(error);
    }
    return current.fetch(request, context);
  };
  return Object.assign(handler, { embassy });
}

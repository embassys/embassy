/**
 * A host of one's own: Embassy on Node and Postgres with a rate limit, a
 * cache, health events, a page and a connector of its own. `server.ts` serves
 * it; the tests build it on an in-memory Postgres.
 */
import type { ShouldThrottle } from '@embassys/core';
import type { NodeEmbassyOptions } from '@embassys/runtime-node';
import { startPostgresEmbassy } from '@embassys/runtime-node';
import { defaultConnectors } from '@embassys/server';
import { memoryCache } from '@embassys/storage';
import { notesPlugin } from './notes.ts';

/**
 * At most `limit` calls a minute to `/mcp` and `/v1` with one token or
 * session. Limits per address belong in front of the server, in its proxy.
 */
export function perCredential(limit: number): ShouldThrottle {
  const windows = new Map<string, { start: number; calls: number }>();
  return (call) => {
    if (call.kind !== 'edge' || !call.credential) return null;
    const now = Date.now();
    const window = windows.get(call.credential);
    if (!window || now - window.start > 60_000) {
      windows.set(call.credential, { start: now, calls: 1 });
      return null;
    }
    window.calls += 1;
    return window.calls > limit ? Math.ceil((window.start + 60_000 - now) / 1000) : null;
  };
}

/** Everything this host adds to Embassy. */
export function hostOptions(): NodeEmbassyOptions {
  return {
    connectors: [...defaultConnectors(), notesPlugin],
    security: { throttle: perCredential(120) },
    // One instance: a cache in memory. Several share one, such as Redis.
    scale: {
      cache: memoryCache(),
      observe: (event) => {
        if (event.kind === 'request_failed') console.warn('embassy', event);
      },
    },
    hooks: {
      routes: (app) => {
        app.get('/', (c) => c.html('<h1>Acme</h1><p><a href="/app">Sign in</a></p>'));
      },
    },
  };
}

/** The server on the Postgres `DATABASE_URL` names, its migrations applied. */
export function start(env: Record<string, string | undefined>) {
  return startPostgresEmbassy(env, hostOptions());
}

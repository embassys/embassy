/**
 * What the server hands the app with each request (D40): the nonce for the
 * page's inline scripts, and a way to call the server's own API in-process
 * with the visitor's cookies, so a page renders with its data and no extra
 * network hop.
 */
import { createIsomorphicFn, getGlobalStartContext } from '@tanstack/react-start';

export interface AppContext {
  nonce: string;
  /** The server's own `fetch` for a same-origin path, as the visitor. */
  api: (path: string, init: RequestInit) => Promise<Response>;
  /** The other servers the visitor signs in to (D152). */
  servers?: readonly string[];
  /** The one of them they use, or null for this server. */
  server?: string | null;
}

function context(): AppContext {
  return getGlobalStartContext() as unknown as AppContext;
}

/** A same-origin call: the browser's `fetch`, or the server's own handler while rendering. */
export const appFetch = createIsomorphicFn()
  .server((path: string, init: RequestInit) => context().api(path, init))
  .client((path: string, init: RequestInit) => fetch(path, init));

/** The other server the visitor uses, as the server renders their page (D152); only on the server. */
export const pageServer = (): string | null => context().server ?? null;

/** The other servers the visitor signs in to, as the server renders their page (D152). */
export const pageServers = (): string[] => [...(context().servers ?? [])];

/** The nonce the server set for this page's inline scripts; none in the browser. */
export const pageNonce = createIsomorphicFn()
  .server((): string | undefined => context().nonce)
  .client((): string | undefined => undefined);

import type { Load } from '../app/data';

export type { Load };

let browserQueries: { fetchQuery: <T>(load: Load<T>) => Promise<T> } | undefined;

/** The browser's query cache, shared with the pages' own loaders by `cached`. */
export function shareQueryClient(client: typeof browserQueries) {
  if (typeof window !== 'undefined') browserQueries = client;
}

/**
 * The pages' 30-second caches, kept in the app's query cache in the browser so
 * pages, route loaders and the pages' loaders share one copy. On the server
 * every request is its own, so nothing is kept between them.
 */
export function cached<T>(load: Load<T>): Promise<T> {
  return browserQueries ? browserQueries.fetchQuery(load) : load.queryFn();
}

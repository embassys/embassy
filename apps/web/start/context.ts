/**
 * Browser fetch & shared query cache for the web SPA.
 */
import type { Load } from '../app/data';

export type { Load };

/** A same-origin call using the browser's `fetch`. */
export const appFetch = (path: string, init?: RequestInit): Promise<Response> => fetch(path, init);

let browserQueries: { fetchQuery: <T>(load: Load<T>) => Promise<T> } | undefined;

/** The browser's query cache, shared with the pages' own loaders by `cached`. */
export function shareQueryClient(client: typeof browserQueries) {
  if (typeof window !== 'undefined') browserQueries = client;
}

/**
 * The pages' 30-second caches, kept in the app's query cache in the browser so
 * pages and loaders share one copy.
 */
export function cached<T>(load: Load<T>): Promise<T> {
  return browserQueries ? browserQueries.fetchQuery(load) : load.queryFn();
}

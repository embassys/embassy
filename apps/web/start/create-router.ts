import { QueryClient } from '@tanstack/react-query';
import { createRouter, type AnyRoute } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { setAppOptions, type AppOptions } from '../app/deployment';
import { setRouter } from '../app/router';
import { pageNonce, shareQueryClient } from './context';

/**
 * The pages read the query as plain strings. A key written more than once
 * keeps every value, so an address the router rebuilds is the one it read,
 * and a signed one (an assistant's sign-in) still verifies instead of being
 * redirected to a rewritten copy.
 */
function parseSearch(search: string): Record<string, string | string[]> {
  const parsed: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(search)) {
    const seen = parsed[key];
    parsed[key] = seen === undefined ? value : [...(Array.isArray(seen) ? seen : [seen]), value];
  }
  return parsed;
}

function stringifySearch(search: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(search))
    for (const one of Array.isArray(value) ? value : [value])
      if (one !== undefined) query.append(key, String(one));
  const text = query.toString();
  return text ? `?${text}` : '';
}

export type { AppOptions };

/** The router `createAppRouter` makes, named through `@tanstack/react-router` for its declarations. */
export type AppRouter<TTree extends AnyRoute> = ReturnType<typeof createRouter<TTree>>;

/**
 * The app's router for a route tree: the server's own (`router.tsx`), or a
 * deployment's, which adds its pages to the app's (D69) and may name its
 * brand, places of its own in the header and contents for every page's head
 * (D89). One router and one query cache per request on the server, and one
 * in the browser.
 */
export function createAppRouter<TTree extends AnyRoute>(
  routeTree: TTree,
  options: AppOptions = {},
): AppRouter<TTree> {
  setAppOptions(options);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } },
  });
  const router = createRouter({
    routeTree,
    basepath: '/app',
    context: { queryClient },
    scrollRestoration: true,
    defaultPreload: false,
    ssr: { nonce: pageNonce() },
    parseSearch,
    stringifySearch,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });
  setRouter(router);
  shareQueryClient(queryClient);
  return router;
}

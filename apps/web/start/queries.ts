/**
 * The data each area's page shows, as queries its route loads first (D40):
 * on the server for the first page, so it arrives with its data, and in the
 * background on later navigation, where the page shows its own loading
 * state until they arrive.
 */
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../app/api';
import type { Load } from '../app/data';
import type { Credential } from '../app/types';
import { sessionQuery } from './session';

export { useQueryLoad } from '../app/data';

/** Your assistants and apps; a guest has none. `query` narrows the list, as the pages ask. */
export const credentialsLoad = (guest: boolean, query = ''): Load<Credential[]> => ({
  queryKey: ['credentials', guest, query],
  queryFn: () => (guest ? Promise.resolve([]) : api<Credential[]>('/v1/credentials' + query)),
});

/**
 * Starts loading a page's queries for a signed-in visitor, made from whether
 * the visitor is a guest (read from the session, which the server knows for
 * each request). The server waits for them so the page arrives with its
 * data; the browser does not, so the page opens at once.
 */
export async function prefetch(
  { queryClient }: { queryClient: QueryClient },
  loads: (guest: boolean) => Load<unknown>[],
): Promise<void> {
  const loading = queryClient
    .ensureQueryData(sessionQuery)
    .then(async (session) => {
      if (session.status !== 'ready') return;
      await Promise.all(loads(!!session.me.guest).map((load) => queryClient.prefetchQuery(load)));
    })
    // The page loads and reports its own failures.
    .catch(() => undefined);
  if (typeof window === 'undefined') await loading;
}

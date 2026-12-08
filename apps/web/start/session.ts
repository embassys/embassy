import { queryOptions } from '@tanstack/react-query';
import { activeServer, otherServers, type Servers } from '../app/servers';
import { loadSession, type State } from '../app/session';

/**
 * Who is signed in and the app's configuration (`/v1/me`, `/app/api/setup`).
 */
export const sessionQuery = queryOptions({
  queryKey: ['session'],
  queryFn: (): Promise<State> => loadSession(),
  staleTime: Infinity,
});

/**
 * The other servers this browser signs in to, and the one in use (D152),
 * seeded from the page's `<meta name="embassy-servers">` tag.
 */
export const serversQuery = queryOptions({
  queryKey: ['servers'],
  queryFn: (): Promise<Servers> =>
    Promise.resolve({ servers: otherServers(), active: activeServer() }),
  staleTime: Infinity,
});

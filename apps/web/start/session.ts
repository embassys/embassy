import { queryOptions } from '@tanstack/react-query';
import { api } from '../app/api';
import { activeServer, type Servers } from '../app/servers';
import { loadSession, type State } from '../app/session';
import { pageServer, pageServers } from './context';

/**
 * Who is signed in and the app's configuration (`/v1/me`, `/app/api/setup`):
 * loaded by the root route, on the server for the first page, so the page
 * arrives showing the person rather than a skeleton.
 */
export const sessionQuery = queryOptions({
  queryKey: ['session'],
  // With another server in use (D152) only the browser holds its session, so
  // the server renders the page loading and the browser loads it.
  queryFn: (): Promise<State> =>
    typeof window === 'undefined' && activeServer()
      ? Promise.resolve({ status: 'loading' })
      : loadSession(),
  staleTime: Infinity,
});

/**
 * The other servers this browser signs in to, and the one in use (D152): as
 * the server read them from the visitor's cookies while rendering, else this
 * server's own call.
 */
export const serversQuery = queryOptions({
  queryKey: ['servers'],
  queryFn: (): Promise<Servers> =>
    typeof window === 'undefined'
      ? Promise.resolve({ servers: pageServers(), active: pageServer() })
      : api<Servers>('/app/api/servers', 'GET', undefined, { quiet: true }),
  staleTime: Infinity,
});

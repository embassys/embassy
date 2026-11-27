/**
 * Other servers this browser signs in to from the web app here (D152): their
 * origins and which one is in use, in cookies of this browser alone, so the
 * page's Content Security Policy lets the app call them and nothing else.
 * The server never fetches them and keeps nothing: the browser signs in on
 * each server's own pages and holds each session itself.
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import * as z from 'zod';
import { apiError } from '../api.ts';
import { parseBody } from '../errors.ts';
import type { RouteModule } from '../services.ts';

export const SERVERS_COOKIE = 'embassy_servers';
export const ACTIVE_COOKIE = 'embassy_server';
/** At most this many other servers at once. */
const MOST = 10;
/** An HTTPS origin, port allowed; never a path. */
const ORIGIN = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/** Whether `host` is a name or address that never leads anywhere public. */
function privateHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    !host.includes('.')
  );
}

/** What someone typed, as another server's origin, or null. */
export function serverOrigin(address: string, own: string): string | null {
  const text = address.trim().toLowerCase();
  const url = URL.canParse(text)
    ? new URL(text)
    : URL.canParse(`https://${text}`)
      ? new URL(`https://${text}`)
      : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
  if (!['', '/'].includes(url.pathname) || url.search || url.hash) return null;
  if (privateHost(url.hostname) || url.origin === own || !ORIGIN.test(url.origin)) return null;
  return url.origin;
}

/** The other servers this browser named, as their cookie keeps them; anything else in it is dropped. */
export function otherServers(c: Context): string[] {
  const kept = (getCookie(c, SERVERS_COOKIE) ?? '').split(' ');
  return [...new Set(kept.filter((origin) => ORIGIN.test(origin)))].slice(0, MOST);
}

/** The other server in use, or null for this one. */
export function activeServer(c: Context): string | null {
  const active = getCookie(c, ACTIVE_COOKIE) ?? '';
  return otherServers(c).includes(active) ? active : null;
}

const addBody = z.strictObject({ address: z.string().max(300) });
const originBody = z.strictObject({ origin: z.string().max(300).nullable() });

export const otherServerRoutes: RouteModule = (app, { publicUrl }) => {
  const cookie = {
    path: '/app',
    httpOnly: true,
    secure: publicUrl.startsWith('https:'),
    sameSite: 'Lax',
    maxAge: 400 * 24 * 60 * 60,
  } as const;
  const keep = (c: Context, servers: string[], active: string | null) => {
    if (servers.length) setCookie(c, SERVERS_COOKIE, servers.join(' '), cookie);
    else deleteCookie(c, SERVERS_COOKIE, { path: '/app' });
    if (active) setCookie(c, ACTIVE_COOKIE, active, cookie);
    else deleteCookie(c, ACTIVE_COOKIE, { path: '/app' });
    return c.json({ servers, active }, 200, { 'cache-control': 'no-store' });
  };

  app.use('/app/api/servers', csrf({ origin: publicUrl }));
  app.use('/app/api/servers/*', csrf({ origin: publicUrl }));
  app.get('/app/api/servers', (c) =>
    c.json({ servers: otherServers(c), active: activeServer(c) }, 200, {
      'cache-control': 'no-store',
    }),
  );
  // Named first, so the page that signs in there may call it.
  app.post('/app/api/servers', async (c) => {
    const { address } = await parseBody(c, addBody);
    const origin = serverOrigin(address, publicUrl);
    if (!origin)
      return apiError(
        c,
        422,
        'server_address_invalid',
        'Enter the server’s address, such as https://embassy.example.com.',
      );
    const servers = [origin, ...otherServers(c).filter((other) => other !== origin)];
    if (servers.length > MOST)
      return apiError(c, 422, 'too_many_servers', `Sign out of a server first: at most ${MOST}.`);
    return keep(c, servers, activeServer(c));
  });
  // The server in use; null for this one.
  app.post('/app/api/servers/active', async (c) => {
    const { origin } = await parseBody(c, originBody);
    const servers = otherServers(c);
    if (origin !== null && !servers.includes(origin))
      return apiError(c, 404, 'server_not_found', 'Add that server first.');
    return keep(c, servers, origin);
  });
  // Forgotten after signing out there.
  app.post('/app/api/servers/remove', async (c) => {
    const { origin } = await parseBody(c, originBody);
    const servers = otherServers(c).filter((other) => other !== origin);
    const active = activeServer(c);
    return keep(c, servers, active === origin ? null : active);
  });
};

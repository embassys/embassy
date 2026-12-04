import type { SignInInfo } from '@embassys/contracts';
import { FAVICON, FONT_PRELOADS, STYLESHEET } from '@embassys/design';
import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';
import { brand, setServedBrand, setServerName } from '../../app/brand';
import { appOptions } from '../../app/deployment';
import { installBrowserDiagnostics } from '../../app/diagnostics';
import { NoticeProvider } from '../notice';
import { SessionProvider } from '../../app/session';
import { AppErrorBoundary } from '../../app/ui/AppErrorBoundary';
import { ErrorReports } from '../../app/ui/ErrorReports';
import { Toasts } from '../../app/ui/bits';
import { signInQuery } from '../signin';
import { serversQuery, sessionQuery } from '../session';
import { setServers, type Servers } from '../../app/servers';

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  // The brand is the build's or the server's, else the server's name (D89, D113), read once the root's loader has the session.
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
      { name: 'color-scheme', content: 'light dark' },
      { title: brand().name },
      ...(appOptions().head?.meta ?? []),
    ],
    links: [
      brand().favicon
        ? { rel: 'icon', href: brand().favicon }
        : { rel: 'icon', href: FAVICON, type: 'image/svg+xml' },
      ...FONT_PRELOADS.map((href) => ({
        rel: 'preload',
        href,
        as: 'font',
        type: 'font/woff2',
        crossOrigin: 'anonymous' as const,
      })),
      { rel: 'stylesheet', href: STYLESHEET },
      // A deployment's own look, after the app's.
      ...(brand().stylesheet ? [{ rel: 'stylesheet', href: brand().stylesheet }] : []),
      ...(appOptions().head?.links ?? []),
    ],
  }),
  // Signed out, the sign-in answer too: it names the server (D113), so the
  // page and the browser draw the same brand on every page.
  loader: async ({ context }) => {
    // Which server's API the page calls (D152), before anything calls it.
    setServers(
      await context.queryClient
        .ensureQueryData(serversQuery)
        .catch(() => ({ servers: [], active: null })),
    );
    const data = await context.queryClient.ensureQueryData(sessionQuery);
    if (data.status !== 'ready')
      await context.queryClient.ensureQueryData(signInQuery).catch(() => undefined);
    return data;
  },
  component: Root,
});

function Root() {
  const { data } = useSuspenseQuery(sessionQuery);
  const servers = useQueryClient().getQueryData<Servers>(serversQuery.queryKey);
  if (servers) setServers(servers);
  // Another server's name and brand are never this app's (D152).
  const here = !servers?.active;
  // The server's brand, from the session or, before sign-in, the sign-in
  // page's answer, before any page renders: the same in the browser, which
  // takes both over from the page, as on the server.
  const signIn = useQueryClient().getQueryData<SignInInfo>(signInQuery.queryKey);
  setServerName(
    data.status === 'ready' && here
      ? (data.setup.server_name ?? signIn?.server_name)
      : signIn?.server_name,
  );
  setServedBrand(
    data.status === 'ready' && here ? (data.setup.brand ?? signIn?.brand) : signIn?.brand,
  );
  useEffect(() => {
    installBrowserDiagnostics();
    document.documentElement.dataset.ready = '1';
  }, []);
  return (
    <Document>
      <SessionProvider initial={data}>
        <NoticeProvider>
          <Toasts>
            <AppErrorBoundary>
              <Outlet />
            </AppErrorBoundary>
            <ErrorReports />
          </Toasts>
        </NoticeProvider>
      </SessionProvider>
    </Document>
  );
}

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <div id="root">{children}</div>
        <Scripts />
      </body>
    </html>
  );
}

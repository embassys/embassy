import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import { PageGate, SignIn, Workspace } from '../../app/App';
import { parse, returnPath, useLocation } from '../../app/router';
import { activeServer } from '../../app/servers';
import { useSession } from '../../app/session';
import { Loading, Notice } from '../../app/ui/bits';
import { SeaPage } from '../../app/ui/SeaPage';
import { useNotice } from '../notice';
import { sessionQuery } from '../session';

/**
 * The signed-in places: the app's header and the current page, or the sign-in
 * screen when nobody is signed in. The privacy policy and terms open for
 * anyone: signed out, on the sea without the header.
 */
export const Route = createFileRoute('/_workspace')({
  // Signed out, a place opens the one sign-in page, which comes back to it.
  // A session that ended while the app was open shows why, on the screen below.
  loader: async ({ context, location }) => {
    const session = await context.queryClient.ensureQueryData(sessionQuery);
    if (parse(`/app${location.pathname}`).page === 'legal') return;
    if (session.status === 'signed-out' && !session.message && !activeServer())
      // The router's location leaves out the app's `/app` base.
      throw redirect({
        href: `/auth/login?return_to=${encodeURIComponent(returnPath(`/app${location.pathname}`))}`,
      });
  },
  component: Places,
});

function Places() {
  const { state } = useSession();
  const { notice, signInMessage } = useNotice();
  const { path } = useLocation();
  const route = parse(path);
  if (state.status === 'loading') return <Loading label={state.label} />;
  if (state.status !== 'ready' && route.page === 'legal')
    return (
      <SeaPage card>
        <Outlet />
      </SeaPage>
    );
  if (state.status === 'signed-out')
    return <SignIn message={state.message || signInMessage} notice={notice} />;
  if (state.status === 'failed')
    return (
      <SeaPage>
        <h1 className="gate-h">This page didn’t load</h1>
        <Notice tone="error">{state.message}</Notice>
        <button type="button" className="b" onClick={() => location.reload()}>
          Try again
        </button>
      </SeaPage>
    );
  return (
    <Workspace
      route={route}
      notice={notice}
      page={
        <PageGate route={route}>
          <Outlet />
        </PageGate>
      }
    />
  );
}

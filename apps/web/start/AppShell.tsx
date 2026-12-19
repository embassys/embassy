import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { PageGate, SignIn, TemplateRedirect, Workspace } from '../app/App';
import { setServedBrand, setServerName } from '../app/brand';
import { installBrowserDiagnostics } from '../app/diagnostics';
import { AccountPage } from '../app/pages/Account';
import { ActivitySplit, FirstUsePane } from '../app/pages/Activity';
import { ActivityEntryPage } from '../app/pages/ActivityEntry';
import { AllowAssistantPage, AssistantPage } from '../app/pages/Assistant';
import { ConnectionPage } from '../app/pages/Connection';
import { AgentsPage, ConnectionsPage } from '../app/pages/Connections';
import { HomeSplit } from '../app/pages/Home';
import { LegalPage } from '../app/pages/Legal';
import { LinksPage } from '../app/pages/Links';
import { PeopleSplit } from '../app/pages/People';
import { PermissionPage } from '../app/pages/Permission';
import { PersonPage } from '../app/pages/Person';
import { QuestionPage } from '../app/pages/Question';
import { RequestPage } from '../app/pages/Request';
import { ReviewPage } from '../app/pages/ResultCard';
import { SentRequestPage } from '../app/pages/SentRequest';
import { SharePage } from '../app/pages/Share';
import {
  modernPath,
  navigate,
  parse,
  returnPath,
  useLocation,
  useSearch,
  type Route,
} from '../app/router';
import { activeServer } from '../app/servers';
import { SessionProvider, useSession, type State } from '../app/session';
import { AppErrorBoundary } from '../app/ui/AppErrorBoundary';
import { ErrorReports } from '../app/ui/ErrorReports';
import { Loading, Notice, Toasts } from '../app/ui/bits';
import { SeaPage } from '../app/ui/SeaPage';
import { GuidePage, type GuideSearch } from './admin/guide';
import { AdminPage } from './admin/page';
import { SignInSetupPage, type SignInSetupSearch } from './admin/sign-in-setup';
import { shareQueryClient } from './context';
import { DevConnectorPage, DevEditorPage, DevelopersPage } from './developers';
import { NoticeProvider, useNotice } from './notice';
import { ConnectionsCallbackPage } from './pages/ConnectionsCallbackPage';
import { ConsentPage } from './pages/ConsentPage';
import { GuestPage } from './pages/GuestPage';
import { InvitePage } from './pages/InvitePage';
import { LoginPage } from './pages/LoginPage';
import { RecoverPage } from './pages/RecoverPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';
import { ServersAddPage } from './pages/ServersAddPage';
import { ServersConnectPage } from './pages/ServersConnectPage';
import { ServersReturnPage } from './pages/ServersReturnPage';
import { SetupPage } from './pages/SetupPage';
import { sessionQuery } from './session';
import { signInQuery } from './signin';

function createQueryClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } },
  });
  shareQueryClient(client);
  return client;
}

/** Root SPA component: initializes query cache, session, brand, and routes all `/app/*` views. */
export function AppShell() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <Boot />
    </QueryClientProvider>
  );
}

/** The setup page, open only while the server has no admin, and left with a full page load. */
const onSetupPage = () =>
  typeof location !== 'undefined' && location.pathname.replace(/\/+$/, '') === '/app/setup';
/** Before the first admin exists no one is signed in. */
const NO_ONE: State = { status: 'signed-out', message: '' };

function Boot() {
  // A server before setup answers `/v1/me` and `/app/api/setup` with 503
  // `not_set_up`, so the setup page reads only the server's sign-in answer.
  const [setupPage] = useState(onSetupPage);
  const session = useQuery({ ...sessionQuery, enabled: !setupPage });
  const signIn = useQuery({
    ...signInQuery,
    enabled: session.data?.status !== 'ready',
  });
  const here = !activeServer();
  const data = session.data ?? (setupPage ? NO_ONE : { status: 'loading' as const });
  setServerName(
    data.status === 'ready' && here
      ? (data.setup.server_name ?? signIn.data?.server_name)
      : signIn.data?.server_name,
  );
  setServedBrand(
    data.status === 'ready' && here ? (data.setup.brand ?? signIn.data?.brand) : signIn.data?.brand,
  );

  useEffect(() => {
    installBrowserDiagnostics();
  }, []);

  const ready = setupPage || !session.isPending;
  useEffect(() => {
    if (ready) document.documentElement.dataset.ready = '1';
  }, [ready]);

  if (!ready && !session.data) return <Loading label="Loading…" />;

  return (
    <SessionProvider initial={data}>
      <NoticeProvider>
        <Toasts>
          <AppErrorBoundary>
            <RouterView />
          </AppErrorBoundary>
          <ErrorReports />
        </Toasts>
      </NoticeProvider>
    </SessionProvider>
  );
}

function Redirect({ to, full = false }: { to: string; full?: boolean }) {
  useEffect(() => {
    if (full || !to.startsWith('/app')) location.replace(to);
    else navigate(to, { replace: true });
  }, [to, full]);
  return <Loading label="Opening…" />;
}

function RouterView() {
  const { path, search } = useLocation();
  const clean = path.replace(/\/+$/, '') || '/app';

  // Legacy redirects
  const modern = modernPath(clean, search);
  if (modern) return <Redirect to={modern} />;
  if (clean === '/app') return <Redirect to="/app/home" />;
  if (clean === '/app/shared') return <Redirect to="/app/people?side=theirs" />;
  if (clean === '/app/you-share') return <Redirect to={`/app/people${search}`} />;

  // Standalone / pre-sign-in routes (no workspace header)
  if (clean === '/app/setup') return <SetupPage />;
  if (clean === '/app/login') return <LoginPage />;
  if (clean === '/app/recover') return <RecoverPage />;
  if (clean === '/app/reset-password') return <ResetPasswordPage />;
  if (clean === '/app/consent') return <ConsentPage />;
  if (clean === '/app/guest') return <GuestPage />;
  if (clean === '/app/share') return <SharePage />;
  if (clean === '/app/connections/callback') return <ConnectionsCallbackPage />;
  if (clean === '/app/servers/add') return <ServersAddPage />;
  if (clean === '/app/servers/connect') return <ServersConnectPage />;
  if (clean === '/app/servers/return') return <ServersReturnPage />;
  const inviteMatch = /^\/app\/invite\/([^/]+)$/.exec(clean);
  if (inviteMatch) return <InvitePage token={decodeURIComponent(inviteMatch[1]!)} />;

  return <WorkspaceView path={clean} />;
}

function WorkspaceView({ path }: { path: string }) {
  const { state } = useSession();
  const { notice, signInMessage } = useNotice();
  const route = parse(path);

  if (state.status === 'loading') return <Loading label={state.label} />;
  if (state.status !== 'ready' && route.page === 'legal') {
    return (
      <SeaPage card>
        <LegalPage doc={route.doc} />
      </SeaPage>
    );
  }
  if (state.status === 'signed-out') {
    if (!state.message && !signInMessage && !activeServer()) {
      return <Redirect to={`/auth/login?return_to=${encodeURIComponent(returnPath(path))}`} full />;
    }
    return <SignIn message={state.message || signInMessage} notice={notice} />;
  }
  if (state.status === 'failed') {
    return (
      <SeaPage>
        <h1 className="gate-h">This page didn’t load</h1>
        <Notice tone="error">{state.message}</Notice>
        <button type="button" className="b" onClick={() => location.reload()}>
          Try again
        </button>
      </SeaPage>
    );
  }

  return (
    <Workspace
      route={route}
      notice={notice}
      page={
        <PageGate route={route}>
          <WorkspaceContent path={path} route={route} isAdmin={!!state.setup.admin} />
        </PageGate>
      }
    />
  );
}

function WorkspaceContent({
  path,
  route,
  isAdmin,
}: {
  path: string;
  route: Route;
  isAdmin: boolean;
}) {
  const search = useSearch();
  switch (route.page) {
    case 'home':
      return <HomeSplit />;
    case 'people':
      return <PeopleSplit />;
    case 'person':
      return (
        <PeopleSplit selected={route.id}>
          <PersonPage dir={route.dir} id={route.id} />
        </PeopleSplit>
      );
    case 'template':
      return <TemplateRedirect dir={route.dir} slug={route.id} />;
    case 'permission':
      return <PermissionPage dir={route.dir} id={route.id} />;
    case 'sent':
      return <SentRequestPage id={route.id} />;
    case 'links':
      return <LinksPage dir={route.dir} />;
    case 'request':
      return (
        <HomeSplit selected={route.id}>
          <RequestPage id={route.id} />
        </HomeSplit>
      );
    case 'review':
      return (
        <HomeSplit selected={route.id}>
          <ReviewPage id={route.id} />
        </HomeSplit>
      );
    case 'question':
      return (
        <HomeSplit selected={route.id}>
          <QuestionPage id={route.id} />
        </HomeSplit>
      );
    case 'connections':
      return <ConnectionsPage />;
    case 'connection':
      return <ConnectionPage id={route.id} />;
    case 'agents':
      return <AgentsPage />;
    case 'assistant':
      return <AssistantPage id={route.id} />;
    case 'allow':
      return <AllowAssistantPage id={route.id} />;
    case 'activity':
      return (
        <ActivitySplit>
          <FirstUsePane />
        </ActivitySplit>
      );
    case 'entry':
      return (
        <ActivitySplit selected={route.id}>
          <ActivityEntryPage trace={route.id} />
        </ActivitySplit>
      );
    case 'account':
      return <AccountPage />;
    case 'legal':
      return <LegalPage doc={route.doc} />;
    case 'admin': {
      if (!isAdmin) return <Redirect to="/app/home" />;
      const sub = path.slice('/app/admin'.length).replace(/^\/+/, '');
      if (!sub) return <AdminPage page="overview" />;
      if (sub === 'server') return <AdminPage page="server" />;
      if (sub === 'access') return <AdminPage page="access" />;
      if (sub === 'email') return <AdminPage page="email" />;
      if (sub === 'people') return <AdminPage page="people" />;
      if (sub === 'services') return <AdminPage page="services" />;
      if (sub === 'sign-in') return <SignInSetupPage search={search as SignInSetupSearch} />;
      const connector = decodeURIComponent(sub);
      return <GuidePage key={connector} connector={connector} search={search as GuideSearch} />;
    }
    case 'developers': {
      const sub = path.slice('/app/developers'.length).replace(/^\/+/, '');
      if (!sub) return <DevelopersPage />;
      if (sub === 'new') return <DevEditorPage />;
      const editMatch = /^connectors\/([^/]+)\/edit$/.exec(sub);
      if (editMatch) {
        const id = decodeURIComponent(editMatch[1]!);
        return <DevEditorPage key={id} id={id} />;
      }
      const viewMatch = /^connectors\/([^/]+)$/.exec(sub);
      if (viewMatch) {
        const id = decodeURIComponent(viewMatch[1]!);
        return <DevConnectorPage key={id} id={id} />;
      }
      return <DevelopersPage />;
    }
    default:
      return <Redirect to="/app/home" />;
  }
}

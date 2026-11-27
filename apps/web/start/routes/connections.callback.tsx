import { createFileRoute } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';
import { api, APIError } from '../../app/api';
import {
  errorRecords,
  recordBrowserError,
  recordError,
  RequestError,
  requestDetails,
} from '../../app/diagnostics';
import { NewAccountPrompt } from '../../app/pages/accounts';
import { SearchWindowPrompt } from '../../app/pages/searchWindow';
import { CONNECT_NEXT, CONNECT_RETURN, startConnect } from '../../app/pages/RequestCard';
import { navigate } from '../../app/router';
import { useSession } from '../../app/session';
import type { Connection, Setup } from '../../app/types';
import { Loading, Notice } from '../../app/ui/bits';
import { useNotice } from '../notice';

/**
 * Where a provider sends the owner back after connecting an account: its codes are taken out of the address
 * first, then checked with the owner's session, and the owner goes back to
 * the page the connection was started from with a notice.
 */
export const Route = createFileRoute('/connections/callback')({ ssr: false, component: Callback });

const CODE = /^[a-zA-Z0-9_.-]{1,80}$/;

/** The page a connection was started from: only a path inside the app. */
function takeReturn() {
  try {
    const back = sessionStorage.getItem(CONNECT_RETURN);
    sessionStorage.removeItem(CONNECT_RETURN);
    return back && /^\/app\/[^/]/.test(back) ? back : '';
  } catch {
    return '';
  }
}

/** The services an account's Reconnect still has to connect, taken once. */
function takeNext(): string[] {
  try {
    const raw = sessionStorage.getItem(CONNECT_NEXT);
    sessionStorage.removeItem(CONNECT_NEXT);
    const next: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(next)
      ? next.filter((slug): slug is string => typeof slug === 'string')
      : [];
  } catch {
    return [];
  }
}

async function finish(
  query: URLSearchParams,
  guest: boolean,
): Promise<{ notice: ReactNode; ok: boolean }> {
  try {
    if (query.has('error')) {
      const code = query.get('error') ?? '';
      const details = {
        ...requestDetails('/app/connections/callback', 'CALLBACK', performance.now()),
        phase: 'Connection callback' as const,
        error: 'ProviderAuthorizationError',
        message: 'The provider did not complete authorization. You can try connecting again.',
        server_reason: CODE.test(code) ? code : 'provider_authorization_failed',
      };
      recordError(details);
      throw new RequestError(details);
    }
    const session = query.get('session_uri');
    if (!session) throw Error('This connection link is incomplete. Start a new connection.');
    const connection = await api<Connection>(
      '/v1/connections/composio/callback?' + new URLSearchParams({ session_uri: session }),
    );
    const notice = (
      <>
        <Notice tone="info">Account connected. You can now review access requests.</Notice>
        {/* A new connector's time limit first (D249), then adding it to your permissions. */}
        {connection?.id && (
          <SearchWindowPrompt
            connection={connection}
            then={!guest && <NewAccountPrompt connection={connection} />}
          />
        )}
      </>
    );
    return { notice, ok: true };
  } catch (e) {
    if (e instanceof APIError && e.details && !errorRecords().some((r) => r.details === e.details))
      recordError(e.details);
    recordBrowserError(e, 'Connection callback');
    return { notice: <Notice tone="error">{(e as Error).message}</Notice>, ok: false };
  }
}

function Callback() {
  const { state } = useSession();
  const { setNotice } = useNotice();
  const guest = state.status === 'ready' && !!state.me.guest;
  const setup = state.status === 'ready' ? state.setup : null;
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    history.replaceState({}, '', '/app/connections');
    void finish(query, guest).then(async ({ notice, ok }) => {
      // This page is usually gone by now (the address above moves the router
      // to Connectors), so what follows runs regardless: the notice, and
      // Reconnect going on to its next service, a failure stopping there.
      const queued = takeNext();
      const [next, ...rest] = ok ? queued : [];
      if (next) {
        const back = takeReturn();
        try {
          const ready = setup ?? (await api<Setup>('/app/api/setup'));
          await startConnect(ready, next, back || undefined, rest);
        } catch (e) {
          setNotice(<Notice tone="error">{(e as Error).message}</Notice>);
          navigate(back || '/app/connections', { replace: true });
        }
        return;
      }
      const back = takeReturn();
      setNotice(notice);
      navigate((ok && back) || '/app/connections', { replace: true });
    });
    // Once, with the address the provider sent the owner back to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <Loading label="Connecting your account…" />;
}

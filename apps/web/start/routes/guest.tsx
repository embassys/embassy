import { createFileRoute } from '@tanstack/react-router';
import { useEffect } from 'react';
import { noticeText } from '../../app/api';
import { navigate, paths } from '../../app/router';
import { startGuest, useSession } from '../../app/session';
import { Loading, Notice } from '../../app/ui/bits';
import { useNotice } from '../notice';

/**
 * An invite email's link, `/app/guest#egl_…`: the token is read from the fragment, which never reaches the
 * server, and removed from the address before anything else, then exchanged
 * for a guest session. Opened again with a session already, it goes Home.
 */
export const Route = createFileRoute('/guest')({ ssr: false, component: GuestLink });

function GuestLink() {
  const { state, reload, signedOut } = useSession();
  const { setNotice } = useNotice();
  useEffect(() => {
    const token = decodeURIComponent(location.hash.slice(1)).trim();
    history.replaceState({}, '', location.pathname);
    const home = () => navigate(paths.home(), { replace: true });
    void (async () => {
      if (token) {
        const started = await startGuest(token);
        if (started) {
          await reload();
          home();
          return;
        }
      }
      const invalid = noticeText('guest_link_invalid');
      if (state.status === 'ready' && !state.me.guest) {
        // Already signed in to an account: that account opens, with the reason.
        setNotice(<Notice tone="info">{invalid}</Notice>);
        home();
      } else if (state.status === 'ready' && !token) {
        // The same guest's session from the link before: carry on with it.
        home();
      } else if (!token) {
        // Opened without a link at all: nothing expired, so just the sign-in page.
        location.replace('/app/login');
      } else {
        signedOut(invalid);
        home();
      }
    })();
    // Once, with the link the page was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <Loading label="Opening your invitation…" />;
}

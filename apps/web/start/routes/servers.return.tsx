import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { chooseServer, finishSignIn } from '../../app/servers';
import { Loading, Notice } from '../../app/ui/bits';
import { SignInPage } from '../signin';

/**
 * Where another server's sign-in comes back (D152): the code is taken out of
 * the address first, then traded for the session this tab keeps, and that
 * server is used from the next page on.
 */
export const Route = createFileRoute('/servers/return')({ ssr: false, component: Return });

function Return() {
  const [problem, setProblem] = useState('');
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    history.replaceState({}, '', location.pathname);
    finishSignIn(query)
      .then((next) => location.assign(next))
      .catch((failure: Error) => setProblem(failure.message));
  }, []);
  if (!problem) return <Loading label="Signing you in…" />;
  return (
    <SignInPage title="Sign-in didn’t finish">
      <Notice tone="error">{problem}</Notice>
      <button
        type="button"
        className="b"
        onClick={async () => {
          await chooseServer(null);
          location.assign('/app/home');
        }}
      >
        Back
      </button>
    </SignInPage>
  );
}

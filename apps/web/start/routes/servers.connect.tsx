import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  chooseServer,
  forgetServer,
  otherServers,
  serverLabel,
  startSignIn,
} from '../../app/servers';
import { Loading, Notice } from '../../app/ui/bits';
import { SignInPage } from '../signin';

/**
 * Signs in to another server this browser named (D152): checks it is an
 * Embassy server that lets this web app sign in, then leaves for its own
 * sign-in page, which comes back to `/app/servers/return`.
 */
export const Route = createFileRoute('/servers/connect')({ ssr: false, component: Connect });

function Connect() {
  const [problem, setProblem] = useState('');
  const query = new URLSearchParams(location.search);
  const server = query.get('server') ?? '';
  useEffect(() => {
    if (!otherServers().includes(server)) {
      setProblem('Add that server first.');
      return;
    }
    startSignIn(server, query.get('next') ?? '/app/home').catch((failure: Error) =>
      setProblem(failure.message),
    );
    // Once, for the server the page was opened for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!problem) return <Loading label={`Opening ${serverLabel(server)}…`} />;
  return (
    <SignInPage title={`Couldn’t sign in to ${serverLabel(server)}`}>
      <Notice tone="error">{problem}</Notice>
      <button
        type="button"
        className="b"
        onClick={async () => {
          if (otherServers().includes(server)) await forgetServer(server);
          else await chooseServer(null);
          location.assign('/app/home');
        }}
      >
        Back
      </button>
    </SignInPage>
  );
}

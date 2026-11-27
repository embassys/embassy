import { createFileRoute, redirect } from '@tanstack/react-router';
import { modernPath, returnPath } from '../../app/router';

/**
 * Any other `/app` address: an old one goes where it lives now
 * (`modernPath`), and anything else to the place the app's router would show.
 */
export const Route = createFileRoute('/$')({
  beforeLoad: ({ location }) => {
    const path = '/app' + location.pathname;
    const target = modernPath(path, location.searchStr) ?? returnPath(path);
    // `returnPath` names a place for every address; Home when it names this one again.
    const href = target.split('?')[0] === path ? '/app/home' : target;
    throw redirect({ href, replace: true });
  },
  component: () => null,
});

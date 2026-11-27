import { createFileRoute, Outlet } from '@tanstack/react-router';
import { ActivitySplit } from '../../../app/pages/Activity';
import { useLocation } from '../../../app/router';

// Activity beside the use you chose on a wide screen (D254): the list stays
// put, with its filters and older pages, while uses open beside it.
export const Route = createFileRoute('/_workspace/activity')({ component: Place });

function Place() {
  // From the address itself, so the list and the use always agree on it.
  const { path } = useLocation();
  const use = /\/activity\/([^/]+)$/.exec(path)?.[1];
  return (
    <ActivitySplit selected={use && decodeURIComponent(use)}>
      <Outlet />
    </ActivitySplit>
  );
}

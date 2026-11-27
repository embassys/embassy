import { accountsLoad, ConnectionsPage } from '../../../app/pages/Connections';
import { createFileRoute } from '@tanstack/react-router';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/connections/')({
  // Connectors come from the permissions' load; agents are on their own page (D171).
  loader: ({ context }) => prefetch(context, (guest) => [accountsLoad(false, guest)]),
  component: ConnectionsPage,
});

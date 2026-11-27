import { createFileRoute } from '@tanstack/react-router';
import { AdminPage, adminQuery } from '../../admin/page';
import { prefetch } from '../../queries';

/** Server admin opens on its overview (D175). */
export const Route = createFileRoute('/_workspace/admin/')({
  loader: ({ context }) => prefetch(context, () => [adminQuery]),
  component: () => <AdminPage page="overview" />,
});

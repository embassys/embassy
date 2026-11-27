import { createFileRoute } from '@tanstack/react-router';
import { AdminPage, adminQuery } from '../../admin/page';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/admin/services')({
  loader: ({ context }) => prefetch(context, () => [adminQuery]),
  component: () => <AdminPage page="services" />,
});

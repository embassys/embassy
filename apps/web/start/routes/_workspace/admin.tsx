import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import { sessionQuery } from '../../session';

/**
 * The admin pages (D40), for admins only: anyone else goes Home before the
 * page loads. The server checks the admin role on every `/v1/admin` call too,
 * so hiding the page is never the protection.
 */
export const Route = createFileRoute('/_workspace/admin')({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData(sessionQuery);
    if (session.status === 'ready' && !session.setup.admin) throw redirect({ href: '/app/home' });
  },
  component: Outlet,
});

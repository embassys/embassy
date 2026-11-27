import { createFileRoute, redirect } from '@tanstack/react-router';

/** `/app` opens Home. */
export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: '/home', replace: true });
  },
});

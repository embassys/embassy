import { createFileRoute, redirect } from '@tanstack/react-router';

// You share is People now (D184); an old link keeps its filters.
export const Route = createFileRoute('/_workspace/you-share/')({
  beforeLoad: ({ location }) => {
    throw redirect({ href: '/app/people' + (location.searchStr || ''), replace: true });
  },
});

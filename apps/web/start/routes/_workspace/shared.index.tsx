import { createFileRoute, redirect } from '@tanstack/react-router';

// Shared with you is People now, showing those who share theirs (D184).
export const Route = createFileRoute('/_workspace/shared/')({
  beforeLoad: () => {
    throw redirect({ href: '/app/people?side=theirs', replace: true });
  },
});

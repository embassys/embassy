import { createFileRoute } from '@tanstack/react-router';
import { LegalPage, legalQuery } from '../../../app/pages/Legal';

/** The server's privacy policy, which anyone may read: rendered on the server, for Google's consent screen too. */
export const Route = createFileRoute('/_workspace/privacy')({
  loader: ({ context }) => context.queryClient.ensureQueryData(legalQuery),
  component: () => <LegalPage doc="privacy" />,
});

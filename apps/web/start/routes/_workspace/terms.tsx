import { createFileRoute } from '@tanstack/react-router';
import { LegalPage, legalQuery } from '../../../app/pages/Legal';

/** The server's terms, which anyone may read. */
export const Route = createFileRoute('/_workspace/terms')({
  loader: ({ context }) => context.queryClient.ensureQueryData(legalQuery),
  component: () => <LegalPage doc="terms" />,
});

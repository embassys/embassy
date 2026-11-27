import { createFileRoute } from '@tanstack/react-router';
import { ConnectionPage } from '../../../app/pages/Connection';

export const Route = createFileRoute('/_workspace/connections/accounts/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <ConnectionPage id={id} />;
}

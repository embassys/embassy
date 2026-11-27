import { createFileRoute } from '@tanstack/react-router';
import { RequestPage } from '../../../app/pages/Request';

export const Route = createFileRoute('/_workspace/requests/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <RequestPage id={id} />;
}

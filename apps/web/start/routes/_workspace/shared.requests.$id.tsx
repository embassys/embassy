import { createFileRoute } from '@tanstack/react-router';
import { SentRequestPage } from '../../../app/pages/SentRequest';

export const Route = createFileRoute('/_workspace/shared/requests/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <SentRequestPage id={id} />;
}

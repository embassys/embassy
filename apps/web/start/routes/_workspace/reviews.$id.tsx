import { createFileRoute } from '@tanstack/react-router';
import { ReviewPage } from '../../../app/pages/ResultCard';

export const Route = createFileRoute('/_workspace/reviews/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <ReviewPage id={id} />;
}

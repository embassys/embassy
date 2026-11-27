import { createFileRoute } from '@tanstack/react-router';
import { ReviewPage } from '../../../app/pages/ResultCard';
import { HomeSplit } from '../../../app/pages/Home';

export const Route = createFileRoute('/_workspace/reviews/$id')({ component: Page });

// Beside Home on a wide screen (D254).
function Page() {
  const { id } = Route.useParams();
  return (
    <HomeSplit selected={id}>
      <ReviewPage id={id} />
    </HomeSplit>
  );
}

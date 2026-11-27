import { createFileRoute } from '@tanstack/react-router';
import { RequestPage } from '../../../app/pages/Request';
import { HomeSplit } from '../../../app/pages/Home';

export const Route = createFileRoute('/_workspace/requests/$id')({ component: Page });

// Beside Home on a wide screen (D254).
function Page() {
  const { id } = Route.useParams();
  return (
    <HomeSplit selected={id}>
      <RequestPage id={id} />
    </HomeSplit>
  );
}

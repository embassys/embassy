import { createFileRoute } from '@tanstack/react-router';
import { QuestionPage } from '../../../app/pages/Question';
import { HomeSplit } from '../../../app/pages/Home';

export const Route = createFileRoute('/_workspace/questions/$id')({ component: Page });

// Beside Home on a wide screen, as a request is (D254, D259).
function Page() {
  const { id } = Route.useParams();
  return (
    <HomeSplit selected={id}>
      <QuestionPage id={id} />
    </HomeSplit>
  );
}

import { createFileRoute } from '@tanstack/react-router';
import { AssistantPage } from '../../../app/pages/Assistant';

export const Route = createFileRoute('/_workspace/connections/assistants/$id/')({
  component: Page,
});

function Page() {
  const { id } = Route.useParams();
  return <AssistantPage id={id} />;
}

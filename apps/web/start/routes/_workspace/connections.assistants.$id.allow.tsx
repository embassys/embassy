import { createFileRoute } from '@tanstack/react-router';
import { AllowAssistantPage } from '../../../app/pages/Assistant';

export const Route = createFileRoute('/_workspace/connections/assistants/$id/allow')({
  component: Page,
});

function Page() {
  const { id } = Route.useParams();
  return <AllowAssistantPage id={id} />;
}

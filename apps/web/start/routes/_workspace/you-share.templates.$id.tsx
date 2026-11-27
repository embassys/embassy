import { createFileRoute } from '@tanstack/react-router';
import { TemplateRedirect } from '../../../app/App';

export const Route = createFileRoute('/_workspace/you-share/templates/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <TemplateRedirect dir="out" slug={id} />;
}

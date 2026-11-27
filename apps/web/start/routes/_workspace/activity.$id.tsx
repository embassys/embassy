import { createFileRoute } from '@tanstack/react-router';
import { ActivityEntryPage } from '../../../app/pages/ActivityEntry';

export const Route = createFileRoute('/_workspace/activity/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <ActivityEntryPage trace={id} />;
}

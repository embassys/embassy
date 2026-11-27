import { createFileRoute } from '@tanstack/react-router';
import { PermissionPage } from '../../../app/pages/Permission';

export const Route = createFileRoute('/_workspace/you-share/permissions/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <PermissionPage dir="out" id={id} />;
}

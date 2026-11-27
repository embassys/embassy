import { createFileRoute } from '@tanstack/react-router';
import { PermissionPage } from '../../../app/pages/Permission';

export const Route = createFileRoute('/_workspace/shared/permissions/$id')({ component: Page });

function Page() {
  const { id } = Route.useParams();
  return <PermissionPage dir="in" id={id} />;
}

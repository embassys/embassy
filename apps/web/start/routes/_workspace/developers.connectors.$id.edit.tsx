import { createFileRoute } from '@tanstack/react-router';
import { DevEditorPage } from '../../developers';

/** Editing one of your connectors in the developer portal (D221). */
export const Route = createFileRoute('/_workspace/developers/connectors/$id/edit')({
  component: DevConnectorEdit,
});

function DevConnectorEdit() {
  const { id } = Route.useParams();
  return <DevEditorPage key={id} id={id} />;
}

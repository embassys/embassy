import { createFileRoute } from '@tanstack/react-router';
import { DevConnectorPage } from '../../developers';

/** A connector in the developer portal, for anyone to read (D212, D221). */
export const Route = createFileRoute('/_workspace/developers/connectors/$id/')({
  component: DevConnector,
});

function DevConnector() {
  const { id } = Route.useParams();
  return <DevConnectorPage key={id} id={id} />;
}

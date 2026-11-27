import { createFileRoute } from '@tanstack/react-router';
import { directionLoad } from '../../../app/pages/model';
import { PeopleSplit } from '../../../app/pages/People';
import { PersonPage } from '../../../app/pages/Person';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/you-share/people/$id')({
  loader: ({ context }) =>
    prefetch(context, (guest) => [directionLoad('out', guest), directionLoad('in', guest)]),
  component: Page,
});

// The person beside People on a wide screen (D186).
function Page() {
  const { id } = Route.useParams();
  return (
    <PeopleSplit selected={id}>
      <PersonPage dir="out" id={id} />
    </PeopleSplit>
  );
}

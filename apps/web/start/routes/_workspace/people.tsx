import { directionLoad } from '../../../app/pages/model';
import { PeopleSplit } from '../../../app/pages/People';
import { createFileRoute } from '@tanstack/react-router';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/people')({
  loader: ({ context }) =>
    prefetch(context, (guest) => [directionLoad('out', guest), directionLoad('in', guest)]),
  component: () => <PeopleSplit />,
});

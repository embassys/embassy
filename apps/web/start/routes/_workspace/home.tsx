import { HomeSplit } from '../../../app/pages/Home';
import { directionLoad, weekLoad } from '../../../app/pages/model';
import { createFileRoute } from '@tanstack/react-router';
import { credentialsLoad, prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/home')({
  loader: ({ context }) =>
    prefetch(context, (guest) => [
      directionLoad('out', guest),
      weekLoad('owner'),
      credentialsLoad(guest),
    ]),
  // Beside the soonest request or result on a wide screen (D254).
  component: () => <HomeSplit />,
});

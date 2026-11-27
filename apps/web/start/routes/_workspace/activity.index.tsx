import { usesLoad, usesPath, type Role } from '../../../app/pages/Activity';
import { FirstUsePane } from '../../../app/pages/Activity';
import { directionLoad } from '../../../app/pages/model';
import { credentialsLoad } from '../../queries';
import { createFileRoute } from '@tanstack/react-router';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/activity/')({
  // The first page of uses, with who each one is about; a filtered list (a person, a permission, an account or an agent) loads in the page.
  loaderDeps: ({ search }: { search: Record<string, string> }) => ({
    role: (search.role === 'requester' ? 'requester' : 'owner') as Role,
    filtered: !!(search.person || search.grant || search.account || search.agent),
  }),
  loader: ({ context, deps: { role, filtered } }) =>
    filtered
      ? undefined
      : // A guest uses nobody else's information: their activity is always the owner's.
        prefetch(context, (guest) => {
          const shown: Role = guest ? 'owner' : role;
          return [
            directionLoad(shown === 'owner' ? 'out' : 'in', guest),
            usesLoad(usesPath(shown)),
            credentialsLoad(guest),
          ];
        }),
  // The list is the layout's (`activity.tsx`); beside it, the newest use on a wide screen.
  component: FirstUsePane,
});

import { createFileRoute } from '@tanstack/react-router';
import { prefetch } from '../../queries';
import {
  SignInSetupPage,
  signInSetupQuery,
  type SignInSetupSearch,
} from '../../admin/sign-in-setup';

/** The sign-in provider's setup (D62); signing in with it comes back here with what happened. */
export const Route = createFileRoute('/_workspace/admin/sign-in')({
  loader: ({ context }) => prefetch(context, () => [signInSetupQuery]),
  component: SignInSetupRoute,
});

function SignInSetupRoute() {
  const search = Route.useSearch() as SignInSetupSearch;
  return <SignInSetupPage search={search} />;
}

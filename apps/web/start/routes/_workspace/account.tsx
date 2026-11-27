import { AccountPage } from '../../../app/pages/Account';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/_workspace/account')({
  component: AccountPage,
});

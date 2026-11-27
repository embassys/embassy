import { LinksPage } from '../../../app/pages/Links';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/_workspace/you-share/links')({
  component: () => <LinksPage dir="out" />,
});

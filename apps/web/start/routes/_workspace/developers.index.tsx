import { createFileRoute } from '@tanstack/react-router';
import { DevelopersPage } from '../../developers';

/** The developer portal (D212): your connectors, and publishing one. */
export const Route = createFileRoute('/_workspace/developers/')({
  component: DevelopersPage,
});

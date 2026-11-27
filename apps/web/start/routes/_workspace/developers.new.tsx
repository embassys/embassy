import { createFileRoute } from '@tanstack/react-router';
import { DevEditorPage } from '../../developers';

/** Defining a new connector in the developer portal (D221). */
export const Route = createFileRoute('/_workspace/developers/new')({
  component: () => <DevEditorPage />,
});

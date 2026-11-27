import { limitsLoad } from '../../../app/pages/assistants';
import { accountsLoad, AgentsPage } from '../../../app/pages/Connections';
import { createFileRoute } from '@tanstack/react-router';
import { prefetch } from '../../queries';

export const Route = createFileRoute('/_workspace/agents')({
  // Disconnected agents stay hidden until asked for. A guest has no agents.
  loader: ({ context }) =>
    prefetch(context, (guest) => (guest ? [] : [accountsLoad(false, guest), limitsLoad()])),
  component: AgentsPage,
});

/** The compiled Todoist reference against the checks every connector passes (`connectorContract`). */
import { connectorContract } from '@embassys/connector-sdk/testing';
import { fakeTodoist, todoistConnector } from './helpers.ts';

const connector = await todoistConnector();
const { fetch } = fakeTodoist();

connectorContract(connector.definition, {
  settings: { clientId: 'client-1', clientSecret: 'secret-1' },
  capabilities: {
    '@embassys/todoist.list_tasks': [
      { name: 'list_tasks, one project', input: { project_id: 'p-inbox' }, fetch },
      { name: 'list_tasks, by label', input: { project_id: 'p-inbox', label: 'shop' }, fetch },
    ],
    '@embassys/todoist.add_task': { input: { title: 'Buy stamps', due: 'tomorrow' }, fetch },
  },
});

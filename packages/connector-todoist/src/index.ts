import { defineConnector, defineConnectorPlugin, defineTasks } from '@embassys/connector-sdk';
import { todoistError } from './api.ts';
import { todoistAuth } from './oauth.ts';
import { todoistSettings, type TodoistSettings } from './settings.ts';
import { setup } from './setup.ts';
import { todoistTasks } from './tasks.ts';

export { API, APP, projectId, projects, todoistError } from './api.ts';
export { DATA_READ_WRITE, SCOPES, scopesFor, todoistAuth } from './oauth.ts';
export { todoistSettings, type TodoistSettings } from './settings.ts';
export { setup as todoistSetup } from './setup.ts';
export { dayAfter, dayBefore, taskFilter, todoistTasks, toTask } from './tasks.ts';

/** Todoist tasks, called directly over the Todoist API with the server's own Todoist app. */
export const todoist = defineConnector<TodoistSettings, typeof todoistAuth>({
  id: 'todoist',
  displayName: 'Todoist',
  kinds: ['task'],
  settings: todoistSettings,
  auth: todoistAuth,
  mapError: todoistError,
  capabilities: [...defineTasks(todoistTasks)],
});

/**
 * Todoist as the server offers it (D109, D189): its setup guide, its
 * headless variables (`EMBASSY_TODOIST_CLIENT_ID`,
 * `EMBASSY_TODOIST_CLIENT_SECRET`) and the client API's name for its
 * service, `todoist`, which Envoy has not got.
 */
export const todoistPlugin = defineConnectorPlugin({
  connector: todoist,
  setupGuide: setup,
  env: 'EMBASSY_TODOIST_',
  clientContract: { services: { task: { slug: 'todoist', name: 'Todoist' } } },
});

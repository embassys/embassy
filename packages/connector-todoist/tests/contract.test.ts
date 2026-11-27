/** Todoist against the checks every connector passes (`connectorContract`), over a fake Todoist API. */
import { connectorContract, jsonResponse } from '@embassys/connector-sdk/testing';
import { todoist, type TodoistSettings } from '../src/index.ts';
import { todoistProjects, todoistTasks } from './fixtures.ts';

const settings: TodoistSettings = {
  clientId: 'ef7d1bcb1a59499583d122b6fcedcf34',
  clientSecret: 'secret 1',
};

/** A fake Todoist answering by path, the same every time, so a read can be followed. */
async function fakeTodoist(input: Request | string | URL, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace(/^\/api\/v1/, '');
  if (path === '/projects') return jsonResponse({ results: todoistProjects, next_cursor: null });
  if (path === '/tasks' && method === 'POST')
    return jsonResponse({ ...todoistTasks[0], id: 'new-1', content: 'Buy stamps' });
  if (path === '/tasks' || path === '/tasks/filter')
    return jsonResponse({ results: todoistTasks, next_cursor: null });
  if (path === '/tasks/t1' && method === 'POST')
    return jsonResponse({ ...todoistTasks[0], content: 'Call the dentist back' });
  if (path === '/tasks/t1/close') return new Response(null, { status: 204 });
  if (path.startsWith('/tasks/')) {
    const found = todoistTasks.find((t) => t.id === decodeURIComponent(path.slice(7)));
    return found ? jsonResponse(found) : jsonResponse({ error: 'Task not found' }, 404);
  }
  return jsonResponse({ error: 'not found' }, 404);
}

connectorContract(todoist, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  capabilities: {
    'tasks.list': [
      { name: 'tasks.list, every project', input: {}, fetch: fakeTodoist },
      { name: 'tasks.list, one project', input: { project: 'Groceries' }, fetch: fakeTodoist },
      { name: 'tasks.list, due by a date', input: { due_by: '2026-10-24' }, fetch: fakeTodoist },
    ],
    'tasks.create': { input: { title: 'Buy stamps' }, fetch: fakeTodoist },
    'tasks.update': {
      input: { task_id: 't1', title: 'Call the dentist back', completed: true },
      fetch: fakeTodoist,
    },
  },
});

/** What the tests share: the Todoist reference file compiled, and a fake provider that records its calls. */
import { readFileSync } from 'node:fs';
import { jsonResponse } from '@embassys/connector-sdk/testing';
import {
  compileConnector,
  importApi,
  parseConnectorFile,
  type CompiledConnector,
  type ConnectorFile,
} from '../src/index.ts';

const here = new URL('./fixtures/', import.meta.url);

export const todoistText = readFileSync(new URL('todoist.connector.yaml', here), 'utf8');
export const todoistDocument = new Uint8Array(readFileSync(new URL('todoist-openapi.json', here)));

/** The Todoist reference file, parsed. */
export function todoistFile(): ConnectorFile {
  const parsed = parseConnectorFile(todoistText);
  if (!parsed.file) throw new Error(JSON.stringify(parsed.problems));
  return parsed.file;
}

/** `file` (the Todoist reference by default) compiled over the Todoist document. */
export async function compiled(file: ConnectorFile = todoistFile()) {
  const imported = await importApi('todoist', file.apis.todoist!, todoistDocument);
  if (!imported.api) throw new Error(JSON.stringify(imported.problems));
  return compileConnector(file, { todoist: imported.api });
}

/** The Todoist reference compiled, which must compile. */
export async function todoistConnector(): Promise<CompiledConnector> {
  const result = await compiled();
  if (!result.connector) throw new Error(JSON.stringify(result.problems));
  return result.connector;
}

/** A copy of `file` with `change` applied to it. */
export function variant<T>(file: T, change: (copy: T) => void): T {
  const copy = structuredClone(file);
  change(copy);
  return copy;
}

/** Todoist's tasks as the provider answers, in its own shapes (as the built-in connector's tests have them). */
const task = (over: { id: string } & Record<string, unknown>) => ({
  user_id: 'u1',
  project_id: 'p-inbox',
  section_id: null,
  parent_id: null,
  labels: [],
  description: '',
  due: null,
  priority: 1,
  checked: false,
  is_deleted: false,
  added_at: '2026-10-20T09:00:00.000000Z',
  ...over,
});

export const todoistTasks = [
  task({
    id: 't1',
    content: 'Call the dentist',
    priority: 4,
    due: { date: '2026-10-24', string: 'Oct 24', is_recurring: false },
  }),
  task({
    id: 't2',
    content: 'Milk',
    project_id: 'p-groceries',
    labels: ['shop'],
    description: 'Oat, 2 cartons',
    due: {
      date: '2026-10-23T17:00:00Z',
      datetime: '2026-10-23T17:00:00Z',
      string: 'today at 5pm',
      is_recurring: false,
    },
  }),
  task({ id: 't3', content: 'Read a book', priority: 2 }),
  task({ id: 't4', content: 'Done already', checked: true }),
];

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

/** A fake Todoist that answers by path and records every call. */
export function fakeTodoist(answer?: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    const call: Call = {
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: text ? JSON.parse(text) : null,
    };
    calls.push(call);
    const given = answer?.(call);
    if (given) return given;
    if (call.url.pathname === '/api/v1/tasks' && call.method === 'GET')
      return jsonResponse({ results: todoistTasks, next_cursor: 'abc.def' });
    if (call.url.pathname === '/api/v1/tasks' && call.method === 'POST')
      return jsonResponse({
        ...todoistTasks[0],
        id: 'new-1',
        content: 'Buy stamps',
        due: null,
        priority: 1,
      });
    if (call.url.pathname === '/api/v1/projects')
      return jsonResponse({ results: [{ id: 'p-inbox', name: 'Inbox' }], next_cursor: null });
    return jsonResponse({ error: 'not found' }, 404);
  };
  return { fetch, calls };
}

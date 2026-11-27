import { ConnectorError, type Capability } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import {
  dayAfter,
  dayBefore,
  taskFilter,
  todoist,
  todoistError,
  todoistSettings,
  type TodoistSettings,
} from '../src/index.ts';
import { todoistProjects, todoistTasks } from './fixtures.ts';

const settings: TodoistSettings = {
  clientId: 'ef7d1bcb1a59499583d122b6fcedcf34',
  clientSecret: 'secret 1',
};

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: string | undefined;
}

/** A fake Todoist that records each call and answers with `answer`, projects always. */
function api(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const call = {
      url: new URL(input instanceof Request ? input.url : input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    if (call.url.pathname === '/api/v1/projects')
      return jsonResponse({ results: todoistProjects, next_cursor: null });
    return answer(call);
  };
  return { fetch, calls };
}

const taskCalls = (calls: Call[]) => calls.filter((c) => c.url.pathname !== '/api/v1/projects');

function capability(id: string): Capability<TodoistSettings> {
  const found = todoist.capabilities.find((c) => c.id === id);
  if (!found) throw new Error(id);
  return found as Capability<TodoistSettings>;
}

function run(id: string, input: unknown, fetch: ReturnType<typeof api>['fetch']) {
  const context = testContext({
    settings,
    fetch,
    connector: todoist,
    now: new Date('2026-10-23T12:00:00Z'),
  });
  const one = capability(id);
  return one.run(context, one.input.parse(input));
}

const page = (results: unknown[], next: string | null = null) =>
  jsonResponse({ results, next_cursor: next });

describe('settings', () => {
  test('take a Client ID and a secret', () => {
    expect(todoistSettings.safeParse(settings).success).toBe(true);
    expect(todoistSettings.safeParse({ ...settings, clientId: 'a b' }).success).toBe(false);
    expect(todoistSettings.safeParse({ ...settings, clientId: 'tdd_abc123def' }).success).toBe(
      true,
    );
  });
});

describe('connecting', () => {
  test('asks for tasks with Todoist’s comma-separated scopes', () => {
    const url = new URL(
      todoist.auth.authorizeUrl({
        settings,
        redirectUri: 'https://t.example/v1/connections/todoist/callback',
        state: 's',
        codeChallenge: 'c',
        kinds: ['task'],
      }),
    );
    expect(url.origin + url.pathname).toBe('https://app.todoist.com/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('data:read_write');
    expect(url.searchParams.get('client_id')).toBe(settings.clientId);
  });

  test('trades the code at Todoist’s token endpoint and keeps the rotated refresh token', async () => {
    const { fetch, calls } = api(() =>
      jsonResponse({
        access_token: 'a1',
        refresh_token: 'r1',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    );
    const tokens = await todoist.auth.exchange(
      { settings, redirectUri: 'https://t.example/cb', code: 'k', codeVerifier: 'v' },
      fetch,
    );
    expect(calls[0]!.url.href).toBe('https://api.todoist.com/oauth/access_token');
    expect(new URLSearchParams(calls[0]!.body).get('client_secret')).toBe('secret 1');
    expect(tokens).toMatchObject({ accessToken: 'a1', refreshToken: 'r1' });
    const refreshed = api(() =>
      jsonResponse({
        access_token: 'a2',
        refresh_token: 'r2',
        expires_in: 3600,
        scope: 'data:read_write',
      }),
    );
    expect(
      await todoist.auth.refresh({ settings, refreshToken: 'r1' }, refreshed.fetch),
    ).toMatchObject({
      accessToken: 'a2',
      refreshToken: 'r2',
      scopes: ['data:read_write'],
    });
  });

  test('names the account by its Todoist ID, labelled with its address', async () => {
    const { fetch, calls } = api(() =>
      jsonResponse({ id: '1234', email: 'ann@example.com', full_name: 'Ann' }),
    );
    expect(await todoist.auth.identify({ accessToken: 't' }, fetch)).toEqual({
      subject: '1234',
      label: 'ann@example.com',
    });
    expect(calls[0]!.url.href).toBe('https://api.todoist.com/api/v1/user');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer t');
  });
});

describe('errors', () => {
  const read = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    todoistError(new Response(null, { status, headers }), {
      text: JSON.stringify(body),
      json: body,
    })!;

  test('a wrong app is the admin’s, an expired sign-in the owner’s', () => {
    expect(read(400, { error: 'invalid_client' }).reason).toBe('provider_configuration_error');
    expect(read(400, { error: 'invalid_grant' }).reason).toBe('reconnect_required');
    expect(read(401, { error_tag: 'AUTH_INVALID_TOKEN' }).reason).toBe('reconnect_required');
    expect(read(403, {}).reason).toBe('insufficient_scope');
    const limited = read(429, {}, { 'retry-after': '30' });
    expect(limited.reason).toBe('rate_limited');
    expect(read(503, {}).reason).toBe('temporarily_unavailable');
  });
});

describe('reading tasks', () => {
  test('lists every open task, soonest due first, with project names and Todoist’s P1 as 1', async () => {
    const { fetch, calls } = api(() =>
      page([...todoistTasks, { ...todoistTasks[0], id: 't9', checked: true }]),
    );
    const out = (await run('tasks.list', {}, fetch)) as { tasks: Record<string, unknown>[] };
    expect(out.tasks.map((t) => t.id)).toEqual(['t2', 't1', 't3']);
    expect(out.tasks[0]).toEqual({
      id: 't2',
      title: 'Milk',
      description: 'Oat, 2 cartons',
      project: 'Groceries',
      due: '2026-10-23T17:00:00Z',
      due_text: 'today at 5pm',
      priority: 4,
      labels: ['shop'],
      url: 'https://app.todoist.com/app/task/t2',
      created_at: '2026-10-20T09:00:00.000000Z',
    });
    expect(out.tasks[1]).toMatchObject({ priority: 1, project: 'Inbox', description: null });
    expect(taskCalls(calls)[0]!.url.pathname).toBe('/api/v1/tasks');
  });

  test('finds a project by name in any case, and releases only its tasks', async () => {
    const { fetch, calls } = api(() => page(todoistTasks));
    const out = (await run('tasks.list', { project: 'groceries' }, fetch)) as {
      tasks: { id: string }[];
    };
    expect(taskCalls(calls)[0]!.url.searchParams.get('project_id')).toBe('p-groceries');
    // Todoist answered with every task: only the project's leave.
    expect(out.tasks.map((t) => t.id)).toEqual(['t2']);
  });

  test('refuses a project the owner has not got', async () => {
    const { fetch } = api(() => page([]));
    await expect(run('tasks.list', { project: 'Work' }, fetch)).rejects.toMatchObject({
      reason: 'todoist.project_not_found',
    });
  });

  test('due by a date across projects asks Todoist’s filter, and keeps to the date', async () => {
    const { fetch, calls } = api(() => page(todoistTasks, 'next-1'));
    const out = (await run('tasks.list', { due_by: '2026-10-23' }, fetch)) as {
      tasks: { id: string }[];
      next_cursor: string;
    };
    const call = taskCalls(calls)[0]!;
    expect(call.url.pathname).toBe('/api/v1/tasks/filter');
    expect(call.url.searchParams.get('query')).toBe('due before: 2026-10-24');
    expect(out.tasks.map((t) => t.id)).toEqual(['t2']);
    expect(out.next_cursor).toBe('f:next-1');
  });

  test('added between two days across projects asks Todoist’s filter for them (D249)', async () => {
    const { fetch, calls } = api(() => page([]));
    await run('tasks.list', { created_from: '2026-05-20', due_by: '2026-10-23' }, fetch);
    const call = taskCalls(calls)[0]!;
    expect(call.url.pathname).toBe('/api/v1/tasks/filter');
    expect(call.url.searchParams.get('query')).toBe(
      'due before: 2026-10-24 & created after: 2026-05-19',
    );
    expect(taskFilter({ createdFrom: '2026-05-20', createdTo: '2026-11-20' })).toBe(
      'created after: 2026-05-19 & created before: 2026-11-21',
    );
    // In one project, its tasks, which the SDK keeps to the days.
    await run('tasks.list', { project: 'Groceries', created_from: '2026-05-20' }, fetch);
    expect(taskCalls(calls)[1]!.url.pathname).toBe('/api/v1/tasks');
  });

  test('a cursor goes back to the call it came from, and a foreign one is refused', async () => {
    const { fetch, calls } = api(() => page([]));
    await run('tasks.list', { due_by: '2026-10-23', cursor: 'f:next-1' }, fetch);
    expect(taskCalls(calls)[0]!.url.searchParams.get('cursor')).toBe('next-1');
    await expect(run('tasks.list', { cursor: 'f:next-1' }, fetch)).rejects.toMatchObject({
      reason: 'invalid_input',
    });
  });

  test('a kept read follows a task by ID, leaving out one done or moved since', async () => {
    const { fetch } = api((call) => {
      const id = call.url.pathname.split('/').pop();
      if (id === 't2') return jsonResponse(todoistTasks[1]);
      if (id === 't1') return jsonResponse({ ...todoistTasks[0], checked: true });
      return jsonResponse({ error: 'Task not found' }, 404);
    });
    const one = capability('tasks.list');
    const context = testContext({ settings, fetch, connector: todoist });
    const out = (await one.keep!.recall(
      context,
      { project: 'Groceries' },
      {
        ids: ['t2', 't1', 'gone'],
        full: [],
      },
    )) as { tasks: { id: string }[] };
    expect(out.tasks.map((t) => t.id)).toEqual(['t2']);
  });
});

describe('adding a task', () => {
  test('sends the title, project, due words and Todoist’s priority', async () => {
    const { fetch, calls } = api(() =>
      jsonResponse({ ...todoistTasks[1], id: 'new-1', content: 'Eggs' }),
    );
    const out = (await run(
      'tasks.create',
      {
        title: 'Eggs',
        project: 'Groceries',
        due: 'tomorrow at 9am',
        priority: 1,
        labels: ['shop'],
      },
      fetch,
    )) as { status: string; task_id: string };
    const call = taskCalls(calls)[0]!;
    expect(call.method).toBe('POST');
    expect(JSON.parse(call.body!)).toEqual({
      content: 'Eggs',
      project_id: 'p-groceries',
      due_string: 'tomorrow at 9am',
      due_lang: 'en',
      priority: 4,
      labels: ['shop'],
    });
    expect(out).toMatchObject({ status: 'created', task_id: 'new-1' });
  });

  test('a date goes as a date, and no project means the inbox', async () => {
    const { fetch, calls } = api(() => jsonResponse({ ...todoistTasks[0], id: 'new-2' }));
    await run('tasks.create', { title: 'Taxes', due: '2026-11-30' }, fetch);
    expect(JSON.parse(taskCalls(calls)[0]!.body!)).toEqual({
      content: 'Taxes',
      due_date: '2026-11-30',
    });
  });

  test('shows the owner what will be added before they confirm', () => {
    const preview = capability('tasks.create').approval.preview!({
      title: 'Eggs',
      project: 'Groceries',
      priority: 2,
    });
    expect(preview).toEqual([
      { label: 'Task', value: 'Eggs' },
      { label: 'Project', value: 'Groceries' },
      { label: 'Priority', value: 'P2' },
    ]);
  });
});

describe('changing a task', () => {
  /** A fake Todoist holding `tasks`, which its update, move, close and reopen change. */
  function todoistWith(...held: ({ id: string } & Record<string, unknown>)[]) {
    const tasks = new Map<string, Record<string, unknown>>(held.map((t) => [t.id, { ...t }]));
    return api((call) => {
      const [, id, action] =
        /^\/api\/v1\/tasks\/([^/]+)(?:\/(\w+))?$/.exec(call.url.pathname) ?? [];
      const task = id ? tasks.get(id) : undefined;
      // As Todoist may, a completed task reads as gone.
      if (!task || (call.method === 'GET' && task.checked))
        return jsonResponse({ error: 'Task not found' }, 404);
      if (call.method === 'GET') return jsonResponse(task);
      const body = call.body ? (JSON.parse(call.body) as Record<string, unknown>) : {};
      if (action === 'close' || action === 'reopen') {
        task.checked = action === 'close';
        return new Response(null, { status: 204 });
      }
      if (action === 'move') task.project_id = body.project_id;
      else {
        if (body.content !== undefined) task.content = body.content;
        if (body.due_string === 'no date') task.due = null;
        else if (body.due_date !== undefined)
          task.due = { date: body.due_date, string: body.due_date };
        if (body.priority !== undefined) task.priority = body.priority;
        if (body.labels !== undefined) task.labels = body.labels;
      }
      return jsonResponse(task);
    });
  }
  const writes = (calls: Call[]) =>
    taskCalls(calls)
      .filter((c) => c.method === 'POST')
      .map((c) => [c.url.pathname, c.body ? JSON.parse(c.body) : undefined]);

  test('sends only the fields that change, Todoist’s priority, and returns the task', async () => {
    const { fetch, calls } = todoistWith(todoistTasks[0]!);
    const out = await run(
      'tasks.update',
      { task_id: 't1', title: 'Call the dentist back', due: '2026-10-30', priority: 1, labels: [] },
      fetch,
    );
    expect(writes(calls)).toEqual([
      [
        '/api/v1/tasks/t1',
        { content: 'Call the dentist back', due_date: '2026-10-30', priority: 4, labels: [] },
      ],
    ]);
    expect(out).toMatchObject({
      status: 'updated',
      task_id: 't1',
      completed: false,
      task: {
        id: 't1',
        title: 'Call the dentist back',
        due: '2026-10-30',
        priority: 1,
        labels: [],
      },
    });
  });

  test('due words go in English, and clear_due removes the due date', async () => {
    const { fetch, calls } = todoistWith(todoistTasks[1]!);
    await run('tasks.update', { task_id: 't2', due: 'next friday' }, fetch);
    const out = await run('tasks.update', { task_id: 't2', clear_due: true }, fetch);
    expect(writes(calls).map(([, body]) => body)).toEqual([
      { due_string: 'next friday', due_lang: 'en' },
      { due_string: 'no date' },
    ]);
    expect(out).toMatchObject({ task: { due: null, due_text: null } });
  });

  test('marks a task complete with Todoist’s close, after any other change', async () => {
    const { fetch, calls } = todoistWith(todoistTasks[0]!);
    const out = await run(
      'tasks.update',
      { task_id: 't1', title: 'Dentist', completed: true },
      fetch,
    );
    expect(writes(calls)).toEqual([
      ['/api/v1/tasks/t1', { content: 'Dentist' }],
      ['/api/v1/tasks/t1/close', {}],
    ]);
    // Todoist no longer reads it once done: the task as last changed.
    expect(out).toMatchObject({
      status: 'completed',
      task_id: 't1',
      completed: true,
      task: { id: 't1', title: 'Dentist' },
    });
  });

  test('reopens a completed task before changing it', async () => {
    const { fetch, calls } = todoistWith({ ...todoistTasks[0]!, checked: true });
    const out = await run('tasks.update', { task_id: 't1', completed: false, priority: 2 }, fetch);
    expect(writes(calls)).toEqual([
      ['/api/v1/tasks/t1/reopen', {}],
      ['/api/v1/tasks/t1', { priority: 3 }],
    ]);
    expect(out).toMatchObject({ status: 'reopened', completed: false, task: { priority: 2 } });
  });

  test('moves a task to a project by name, and not when it is there already', async () => {
    const { fetch, calls } = todoistWith(todoistTasks[0]!);
    const out = await run('tasks.update', { task_id: 't1', project: 'groceries' }, fetch);
    expect(writes(calls)).toEqual([['/api/v1/tasks/t1/move', { project_id: 'p-groceries' }]]);
    expect(out).toMatchObject({ task: { project: 'Groceries' } });
    calls.length = 0;
    await run('tasks.update', { task_id: 't1', project: 'Groceries' }, fetch);
    expect(writes(calls)).toEqual([]);
  });

  test('refuses a task the owner has not got, and a project, before changing anything', async () => {
    const { fetch, calls } = todoistWith(todoistTasks[0]!);
    for (const input of [
      { task_id: 'gone', completed: true },
      { task_id: 'gone', completed: false },
      { task_id: 'gone', title: 'New' },
      { task_id: '../projects', title: 'New' },
    ])
      await expect(run('tasks.update', input, fetch)).rejects.toMatchObject({
        reason: 'todoist.task_not_found',
        detail: expect.stringContaining('no Todoist task'),
      });
    await expect(
      run('tasks.update', { task_id: 't1', project: 'Work', completed: true }, fetch),
    ).rejects.toMatchObject({ reason: 'todoist.project_not_found' });
    expect(writes(calls).filter(([path]) => !String(path).endsWith('/reopen'))).toEqual([]);
  });

  test('an update that changes nothing, or sets and clears the due date, is refused before asking', () => {
    const input = capability('tasks.update').input;
    expect(input.safeParse({ task_id: 't1' }).success).toBe(false);
    expect(input.safeParse({ task_id: 't1', clear_due: false }).success).toBe(false);
    expect(input.safeParse({ task_id: 't1', due: 'today', clear_due: true }).success).toBe(false);
    expect(input.safeParse({ task_id: 't1', completed: false }).success).toBe(true);
  });

  test('shows the owner which task and what changes before they confirm', () => {
    const preview = capability('tasks.update').approval.preview!;
    expect(preview({ task_id: 't1', completed: true })).toEqual([
      { label: 'Action', value: 'Mark complete' },
      { label: 'Task', value: 'https://app.todoist.com/app/task/t1' },
    ]);
    expect(
      preview({
        task_id: 't2',
        title: 'Oat milk',
        description: '',
        clear_due: true,
        priority: 1,
        labels: ['shop'],
        project: 'Inbox',
      }),
    ).toEqual([
      { label: 'Action', value: 'Change the task' },
      { label: 'Task', value: 'https://app.todoist.com/app/task/t2' },
      { label: 'New title', value: 'Oat milk' },
      { label: 'Notes', value: 'Remove the notes' },
      { label: 'Due', value: 'Remove the due date' },
      { label: 'Priority', value: 'P1' },
      { label: 'Labels', value: 'shop' },
      { label: 'Move to', value: 'Inbox' },
    ]);
    expect(preview({ task_id: 't1', completed: false, due: 'tomorrow' })).toEqual([
      { label: 'Action', value: 'Change and reopen' },
      { label: 'Task', value: 'https://app.todoist.com/app/task/t1' },
      { label: 'Due', value: 'tomorrow' },
    ]);
  });
});

test('the day after or before a date crosses months and years', () => {
  expect(dayAfter('2026-10-31')).toBe('2026-11-01');
  expect(dayAfter('2026-12-31')).toBe('2027-01-01');
  expect(dayBefore('2026-11-01')).toBe('2026-10-31');
  expect(dayBefore('2027-01-01')).toBe('2026-12-31');
});

test('a failed call is a ConnectorError', async () => {
  const { fetch } = api(() => jsonResponse({ error_tag: 'AUTH_INVALID_TOKEN' }, 401));
  await expect(run('tasks.list', {}, fetch)).rejects.toBeInstanceOf(ConnectorError);
});

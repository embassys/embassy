/** Runs the real Todoist connector against the HTTP mock Todoist server. */
import { todoist, type TodoistSettings } from '@embassys/connector-todoist';
import { codeChallenge, ConnectorError, type Capability } from '@embassys/connector-sdk';
import { connectorContract, testContext } from '@embassys/connector-sdk/testing';
import { type RunningMockServer } from '@embassys/mock-provider';
import { people } from '@embassys/people';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { startMockTodoist, type TodoistMockProvider } from '../src/index.ts';

let server: RunningMockServer<TodoistMockProvider>;
const settings: TodoistSettings = {
  clientId: 'mock_todoist_client_id',
  clientSecret: 'mock_todoist_client_secret',
};

beforeAll(async () => {
  server = await startMockTodoist();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.reset();
});

const contractFetch: typeof fetch = (input, init) => {
  const req = input instanceof Request ? new Request(input, init) : new Request(input, init);
  if (req.headers.get('authorization') === 'Bearer test-token') {
    const headers = new Headers(req.headers);
    headers.set('authorization', 'Bearer todoist-access-kai');
    return server.fetch(new Request(req, { headers }));
  }
  return server.fetch(req);
};

connectorContract(todoist, {
  settings,
  now: new Date('2026-10-23T12:00:00Z'),
  account: { subject: 'todoist-user-kai', label: people.kai.email },
  capabilities: {
    'tasks.list': [
      { name: 'tasks.list all projects', input: {}, fetch: contractFetch },
      { name: 'tasks.list one project', input: { project: 'Work' }, fetch: contractFetch },
      { name: 'tasks.list due_by filter', input: { due_by: '2026-10-26' }, fetch: contractFetch },
    ],
    'tasks.create': {
      input: { title: 'Follow up', project: 'Inbox', due: '2026-10-29', priority: 2 },
      fetch: contractFetch,
    },
    'tasks.update': {
      input: { task_id: 'task-1', title: 'Updated task', priority: 2, clear_due: true },
      fetch: contractFetch,
    },
  },
});

describe('@embassys/mock-todoist HTTP server', () => {
  function cap(id: string): Capability<TodoistSettings> {
    return todoist.capabilities.find((c) => c.id === id) as Capability<TodoistSettings>;
  }

  function ctx(accessToken = 'todoist-access-kai') {
    return testContext({
      settings,
      fetch: (input, init) => server.fetch(input, init),
      connector: todoist,
      account: { subject: 'todoist-user-kai', label: people.kai.email },
      accessToken,
      now: new Date('2026-10-23T12:00:00Z'),
    });
  }

  it('enforces refresh-token rotation and OAuth2 flow', async () => {
    const proxyFetch: typeof fetch = (input, init) => server.fetch(input, init);
    const redirectUri = 'https://embassy.example/v1/connections/todoist/callback';
    const codeVerifier = 'todoist-verifier-0123456789abcdef0123456789abcdef';
    const challenge = await codeChallenge(codeVerifier);
    const authUrl = todoist.auth.authorizeUrl({
      settings,
      redirectUri,
      state: 'td-state',
      codeChallenge: challenge,
      kinds: ['task'],
    });
    const consent = await proxyFetch(authUrl, { redirect: 'manual' });
    expect(consent.status).toBe(302);
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;

    const tokens = await todoist.auth.exchange(
      { settings, code, redirectUri, codeVerifier },
      proxyFetch,
    );
    const account = await todoist.auth.identify({ accessToken: tokens.accessToken }, proxyFetch);
    expect(account).toEqual({ subject: 'todoist-user-kai', label: people.kai.email });

    const rotated = await todoist.auth.refresh(
      { settings, refreshToken: tokens.refreshToken! },
      proxyFetch,
    );
    expect(rotated.refreshToken).not.toBe(tokens.refreshToken);

    // Reusing the old refresh token is refused as reconnect_required.
    await expect(
      todoist.auth.refresh({ settings, refreshToken: tokens.refreshToken! }, proxyFetch),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ConnectorError && e.reason === 'reconnect_required',
    );
  });

  it('supports create, update, move, complete and reopen lifecycle', async () => {
    const c = ctx();
    const created = (await cap('tasks.create').run(
      c,
      cap('tasks.create').input.parse({ title: 'Lifecycle task', project: 'Inbox', priority: 3 }),
    )) as { task_id: string };

    const movedAndCleared = (await cap('tasks.update').run(
      c,
      cap('tasks.update').input.parse({
        task_id: created.task_id,
        project: 'Work',
        title: 'Moved task',
        clear_due: true,
      }),
    )) as { task: { project: string; title: string; due: string | null }; completed: boolean };
    expect(movedAndCleared.task.project).toBe('Work');
    expect(movedAndCleared.task.title).toBe('Moved task');
    expect(movedAndCleared.task.due).toBeNull();
    expect(movedAndCleared.completed).toBe(false);

    const closed = (await cap('tasks.update').run(
      c,
      cap('tasks.update').input.parse({ task_id: created.task_id, completed: true }),
    )) as { completed: boolean };
    expect(closed.completed).toBe(true);

    const reopened = (await cap('tasks.update').run(
      c,
      cap('tasks.update').input.parse({ task_id: created.task_id, completed: false }),
    )) as { completed: boolean };
    expect(reopened.completed).toBe(false);
  });
});

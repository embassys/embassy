import { ConnectorError } from '@embassys/connector-sdk';
import { jsonResponse, testContext } from '@embassys/connector-sdk/testing';
import { toTask } from '@embassys/connector-todoist';
import { describe, expect, test } from 'vite-plus/test';
import { OUTSIDE_LIMITS } from '../src/index.ts';
import { fakeTodoist, todoistConnector, todoistTasks } from './helpers.ts';

const listTasks = async () => (await todoistConnector()).capabilities[0]!;
const addTask = async () => (await todoistConnector()).capabilities[1]!;

/** The limits an approval of list_tasks set: the inbox, due in October 2026. */
const LIMITS = {
  projects: [{ value: 'p-inbox', label: 'Inbox' }],
  window: { start: '2026-10-01', end: '2026-10-31T23:59:59Z' },
};

describe('running a compiled tool', () => {
  test('a read makes its one call and maps each record as the built-in connector does', async () => {
    const { fetch, calls } = fakeTodoist();
    const capability = await listTasks();
    const output = (await capability.run(
      testContext({ settings: {}, fetch }),
      capability.input.parse({ project_id: 'p-inbox', label: 'shop' }),
    )) as {
      records: Record<string, unknown>[];
      cursor: string | null;
      withheld: number;
    };
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.href).toBe(
      'https://api.todoist.com/api/v1/tasks?project_id=p-inbox&label=shop&limit=50',
    );
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer test-token');
    // The same records as the code connector's, the project's name aside (that needs a second call).
    const open = todoistTasks.filter((t) => !t.checked);
    expect(output.records).toEqual(
      open.map((t) => ({ ...toTask(t as never, new Map()), project: null })),
    );
    expect(output.cursor).toBe('abc.def');
    expect(output.withheld).toBe(0);
  });

  test('the next page token goes back as the call’s cursor', async () => {
    const { fetch, calls } = fakeTodoist();
    const capability = await listTasks();
    await capability.run(
      testContext({ settings: {}, fetch }),
      capability.input.parse({ project_id: 'p-inbox', cursor: 'abc.def' }),
    );
    expect(calls[0]!.url.searchParams.get('cursor')).toBe('abc.def');
  });

  test('with limits, a call outside them is refused before any call', async () => {
    const { fetch, calls } = fakeTodoist();
    const capability = await listTasks();
    const context = testContext({ settings: {}, fetch, bindings: { limits: LIMITS } });
    const refused = capability.run(context, capability.input.parse({ project_id: 'p-groceries' }));
    await expect(refused).rejects.toMatchObject({ reason: OUTSIDE_LIMITS });
    expect(calls).toHaveLength(0);
  });

  test('with limits, a record outside them is withheld, never released', async () => {
    const { fetch } = fakeTodoist(() =>
      jsonResponse({
        results: [
          todoistTasks[0], // due Oct 24: inside
          { ...todoistTasks[0], id: 'late', due: { date: '2026-12-01', string: 'Dec 1' } }, // outside
          todoistTasks[2], // no date: inside
        ],
        next_cursor: null,
      }),
    );
    const capability = await listTasks();
    const context = testContext({ settings: {}, fetch, bindings: { limits: LIMITS } });
    const output = (await capability.run(
      context,
      capability.input.parse({ project_id: 'p-inbox' }),
    )) as {
      records: { id: string }[];
      withheld: number;
      cursor: string | null;
    };
    expect(output.records.map((r) => r.id)).toEqual(['t1', 't3']);
    expect(output.withheld).toBe(1);
    expect(output.cursor).toBeNull();
  });

  test('a write sends its body without the inputs left out, and returns what was made', async () => {
    const { fetch, calls } = fakeTodoist();
    const capability = await addTask();
    const record = await capability.run(
      testContext({ settings: {}, fetch }),
      capability.input.parse({ title: 'Buy stamps', due: 'tomorrow', priority: 1 }),
    );
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.body).toEqual({
      content: 'Buy stamps',
      due_string: 'tomorrow',
      due_lang: 'en',
      priority: 4,
    });
    expect(record).toMatchObject({
      id: 'new-1',
      title: 'Buy stamps',
      priority: 4,
      url: 'https://app.todoist.com/app/task/new-1',
    });
  });

  test('an answer that does not fit the record is invalid_response, not passed on', async () => {
    const { fetch } = fakeTodoist(() =>
      jsonResponse({ results: [{ id: 't1', content: 'x', priority: 9, labels: [] }] }),
    );
    const capability = await listTasks();
    const run = capability.run(
      testContext({ settings: {}, fetch }),
      capability.input.parse({ project_id: 'p-inbox' }),
    );
    await expect(run).rejects.toBeInstanceOf(ConnectorError);
    await expect(run).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  test('a path value cannot move the call to another server or path', async () => {
    const connector = await todoistConnector();
    const tool = connector.tools[0]!;
    const { fetch, calls } = fakeTodoist(() => jsonResponse({ results: [] }));
    // A tool whose path takes an input: encoded, it stays one segment on the same server.
    const capability = connector.capabilities[0]!;
    const original = tool.operation;
    tool.operation = {
      ...original,
      path: '/api/v1/tasks/{task_id}',
      parameters: [{ name: 'task_id', in: 'path', required: true, schema: {} }],
    };
    tool.with = { task_id: tool.with.label! };
    await capability.run(testContext({ settings: {}, fetch }), {
      project_id: 'p',
      label: '../../../evil?x=1#',
    });
    expect(calls[0]!.url.origin).toBe('https://api.todoist.com');
    expect(calls[0]!.url.pathname).toBe('/api/v1/tasks/..%2F..%2F..%2Fevil%3Fx%3D1%23');
    tool.operation = original;
  });

  test('provider failures read as the SDK’s reasons', async () => {
    const { fetch } = fakeTodoist(() => jsonResponse({ error: 'expired' }, 401));
    const capability = await listTasks();
    await expect(
      capability.run(
        testContext({ settings: {}, fetch }),
        capability.input.parse({ project_id: 'p-inbox' }),
      ),
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
  });

  test('a path value of . or .. is refused, so the call cannot reach another path', async () => {
    const connector = await todoistConnector();
    const tool = connector.tools[0]!;
    const { fetch, calls } = fakeTodoist(() => jsonResponse({ results: [] }));
    const original = tool.operation;
    tool.operation = {
      ...original,
      path: '/api/v1/tasks/{task_id}/x',
      parameters: [{ name: 'task_id', in: 'path', required: true, schema: {} }],
    };
    const originalWith = tool.with;
    tool.with = { task_id: tool.with.label! };
    for (const label of ['..', '.'])
      await expect(
        connector.capabilities[0]!.run(testContext({ settings: {}, fetch }), {
          project_id: 'p',
          label,
        }),
      ).rejects.toMatchObject({ reason: 'invalid_input' });
    expect(calls).toHaveLength(0);
    tool.operation = original;
    tool.with = originalWith;
  });
});

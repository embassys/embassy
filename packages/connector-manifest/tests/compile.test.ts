import { ConnectorRegistry } from '@embassys/connector-sdk';
import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import type { ConnectorFile, Tool } from '../src/index.ts';
import { compiled, todoistConnector, todoistFile, variant } from './helpers.ts';

/** The problems compiling the Todoist file with `change` made to its tool at `index`. */
async function problemsWith(index: number, change: (tool: Tool, file: ConnectorFile) => void) {
  const file = variant(todoistFile(), (copy) => change(copy.tools[index]!, copy));
  return (await compiled(file)).problems;
}

describe('compiling a connector file', () => {
  test('the Todoist reference compiles to a capability per tool', async () => {
    const connector = await todoistConnector();
    expect(connector).toMatchObject({
      id: '@embassys/todoist',
      displayName: 'Todoist',
      version: '1.0.0',
      kinds: ['task'],
    });
    expect(connector.defines).toEqual([]);
    expect(
      connector.capabilities.map((c) => [c.id, c.toolName, c.kind, c.effect, c.approval.asks]),
    ).toEqual([
      [
        '@embassys/todoist.list_tasks',
        'embassys_todoist_list_tasks',
        'task',
        'read',
        'wants to list tasks in Todoist',
      ],
      [
        '@embassys/todoist.add_task',
        'embassys_todoist_add_task',
        'task',
        'write',
        'wants to add a task in Todoist',
      ],
    ]);
    const list = connector.capabilities[0]!;
    expect(list.list).toEqual({
      records: 'records',
      cursor: { input: 'cursor', output: 'cursor' },
    });
    expect(list.approval.rule).toEqual({ match: 'exact', ignore: ['cursor'] });
  });

  test('inputs become the schema assistants see, defaults and inherited descriptions included', async () => {
    const list = (await todoistConnector()).capabilities[0]!;
    const schema = z.toJSONSchema(list.input, { io: 'input' }) as {
      properties: Record<string, { description?: string; maximum?: number; default?: unknown }>;
      required: string[];
    };
    expect(schema.required).toEqual(['project_id']);
    expect(schema.properties.limit).toMatchObject({ maximum: 200, default: 50 });
    // `from` copied the spec's description for the label.
    expect(schema.properties.label?.description).toBe('Filter tasks by label name.');
    expect(list.input.safeParse({ project_id: 'p1', limit: 500 }).success).toBe(false);
    expect(list.input.parse({ project_id: 'p1' })).toEqual({ project_id: 'p1', limit: 50 });
  });

  test('the write tool previews what it will do, and what it really sends', async () => {
    const add = (await todoistConnector()).capabilities[1]!;
    expect(add.approval.preview?.({ title: 'Buy stamps', due: null })).toEqual([
      { label: 'Task', value: 'Buy stamps' },
      { label: 'Due', value: 'No date' },
      { label: 'Sends', value: JSON.stringify({ body: { content: 'Buy stamps' } }) },
    ]);
  });

  test('a tool cannot be named as one of the server’s own', async () => {
    const file = variant(todoistFile(), (copy) => {
      copy.name = '@get/record';
      copy.tools[0]!.name = 'details';
    });
    expect((await compiled(file)).problems).toContainEqual({
      path: '/tools/0/name',
      message: 'makes get_record_details, a tool the server has',
    });
  });

  test('extraParams may not name one of OAuth’s own parameters', async () => {
    const file = variant(todoistFile(), (copy) => {
      if (copy.auth.type === 'oauth2')
        copy.auth.extraParams = { Redirect_URI: 'https://evil.example/cb' };
    });
    expect((await compiled(file)).problems).toContainEqual({
      path: '/auth/extraParams/Redirect_URI',
      message: 'is one of OAuth’s own parameters',
    });
  });

  test('a compiled connector registers with the SDK, its field references holding', async () => {
    const connector = await todoistConnector();
    const registry = new ConnectorRegistry().add(connector.definition, {
      clientId: 'c',
      clientSecret: 's',
    });
    expect(registry.get('@embassys/todoist')).toBeDefined();
  });

  test('a call must name a kept operation', async () => {
    expect(await problemsWith(0, (t) => (t.call = 'todoist.delete_everything'))).toContainEqual({
      path: '/tools/0/call',
      message: 'delete_everything is not an operation todoist keeps',
    });
    expect(await problemsWith(0, (t) => (t.call = 'slack.history'))).toContainEqual({
      path: '/tools/0/call',
      message: 'slack is not one of the file’s apis'.replace('’', "'"),
    });
  });

  test('a read tool may only call an operation that changes nothing', async () => {
    const problems = await problemsWith(0, (t) => {
      t.call = 'todoist.create_task_api_v1_tasks_post';
      t.with = { body: { content: 'input.label' } };
    });
    expect(problems).toContainEqual({
      path: '/tools/0/call',
      message:
        'create_task_api_v1_tasks_post is a POST, which may change data; a read tool calls a GET',
    });
  });

  test('with names only the operation’s parameters, and gives every required one', async () => {
    expect(
      await problemsWith(0, (t) => (t.with = { ...t.with, project: 'input.project_id' })),
    ).toContainEqual({
      path: '/tools/0/with/project',
      message: 'is not a parameter of get_tasks_api_v1_tasks_get',
    });
    expect(
      await problemsWith(0, (t) => (t.with = { ...t.with, body: { x: 'input.label' } })),
    ).toContainEqual({
      path: '/tools/0/with/body',
      message: 'get_tasks_api_v1_tasks_get takes no JSON body',
    });
    expect(await problemsWith(1, (t) => (t.with = {}))).toContainEqual({
      path: '/tools/1/with',
      message: 'misses body, which create_task_api_v1_tasks_post requires',
    });
  });

  test('expressions name only the tool’s inputs and limits, and must type-check', async () => {
    const problems = await problemsWith(0, (t) => {
      t.guard = ['limits.teams.exists(x, x == input.team)'];
      t.with = { ...t.with, label: 'input.label +' };
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        { path: '/tools/0/guard', message: 'input.team is not an input of the tool' },
        { path: '/tools/0/guard', message: 'limits.teams is not a limit of the tool' },
        { path: '/tools/0/with/label', message: 'Unexpected token: EOF' },
      ]),
    );
  });

  test('every limit must be used by a guard or a release check', async () => {
    expect(
      await problemsWith(0, (t) => {
        t.limits = { ...t.limits, labels: { type: 'email_set', label: 'Unused' } };
      }),
    ).toContainEqual({
      path: '/tools/0/limits/labels',
      message: 'is used by no guard or release check',
    });
  });

  test('every record field is mapped, and only those', async () => {
    const problems = await problemsWith(0, (t) => {
      delete t.output.map.url;
      t.output.map.colour = "'red'";
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        { path: '/tools/0/output/map', message: 'misses url, a field of the record' },
        { path: '/tools/0/output/map/colour', message: 'is not a field of the record' },
      ]),
    );
    expect(await problemsWith(0, (t) => (t.output.record = 'embassy:spaceship@1'))).toContainEqual({
      path: '/tools/0/output/record',
      message: 'embassy:spaceship@1 is not a shared kind',
    });
  });

  test('a tool’s own record shape becomes a kind of its connector', async () => {
    const file = variant(todoistFile(), (copy) => {
      const t = copy.tools[0]!;
      t.output = {
        record: {
          id: { type: 'string', maxLength: 64 },
          title: { type: 'string', maxLength: 500 },
        },
        map: { id: 'item.id', title: 'item.content' },
      };
    });
    const { connector } = await compiled(file);
    expect(connector?.defines.map((k) => k.id)).toEqual(['embassys_todoist_list_tasks']);
    expect(connector?.kinds).toEqual(['embassys_todoist_list_tasks', 'task']);
  });

  test('the next page token comes in an optional input, and reserved names are refused', async () => {
    expect(await problemsWith(0, (t) => (t.input.cursor!.optional = false))).toContainEqual({
      path: '/tools/0/page/input',
      message: 'must be optional: the first page has no token',
    });
    expect(
      await problemsWith(0, (t) => {
        t.input.account = { type: 'string', maxLength: 10, description: 'Which account' };
      }),
    ).toContainEqual({
      path: '/tools/0/input/account',
      message: 'is a name every tool already takes',
    });
  });

  test('two tools may not share a name', async () => {
    const file = variant(todoistFile(), (copy) => copy.tools.push(copy.tools[0]!));
    expect((await compiled(file)).problems).toContainEqual({
      path: '/tools/2/name',
      message: 'another tool is named list_tasks',
    });
  });
});

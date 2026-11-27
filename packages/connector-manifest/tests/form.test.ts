/**
 * A connector file made from the portal's form (D221): the Todoist reference's
 * rule template with its name, APIs and sign-in as fields gives a file that
 * compiles as the reference does, each API keeps the operations called on it,
 * and a problem in the template is at its line in the template.
 */
import { describe, expect, test } from 'vite-plus/test';
import {
  compileConnector,
  connectorFromForm,
  importApi,
  parseConnectorFile,
} from '../src/index.ts';
import type { ConnectorForm } from '../src/index.ts';
import { todoistDocument, todoistText } from './helpers.ts';

/** The reference file from `options:` on: its pickers and tools. */
const RULES = todoistText.slice(todoistText.indexOf('\noptions:') + 1);

const form = (rules = RULES): ConnectorForm => ({
  name: '@olive/tasks',
  version: '1.0.0',
  title: 'Tasks',
  apis: [
    {
      name: 'todoist',
      openapi: 'https://developer.todoist.com/openapi.json',
      sha256: '2a07a2e0f5f89ef08cea78c7c78d9226b7a78693593b429cafe171eae91f0d4a',
    },
  ],
  auth: {
    type: 'oauth2',
    authorizeUrl: 'https://app.todoist.com/oauth/authorize',
    tokenUrl: 'https://api.todoist.com/oauth/access_token',
    scopes: ['data:read_write'],
    clientAuth: 'body',
    identify: {
      call: 'todoist.user_info_api_v1_user_get',
      subject: 'response.id',
      label: 'response.id',
    },
  },
  rules,
});

describe('a connector file from the form', () => {
  test('compiles as the reference does, each API keeping the operations called on it', async () => {
    const made = connectorFromForm(form());
    if (made.text === null) throw new Error(JSON.stringify(made.problems));
    const parsed = parseConnectorFile(made.text);
    if (!parsed.file) throw new Error(JSON.stringify(parsed.problems));
    expect(parsed.file.name).toBe('@olive/tasks');
    expect(new Set(parsed.file.apis.todoist!.operations)).toEqual(
      new Set([
        'get_tasks_api_v1_tasks_get',
        'create_task_api_v1_tasks_post',
        'get_projects_api_v1_projects_get',
        'user_info_api_v1_user_get',
      ]),
    );
    const imported = await importApi('todoist', parsed.file.apis.todoist!, todoistDocument);
    const compiled = compileConnector(parsed.file, { todoist: imported.api! });
    expect(compiled.problems).toEqual([]);
    expect(compiled.connector!.capabilities.map((c) => c.id)).toContain('@olive/tasks.list_tasks');
  });

  test('a problem in the rule template is at its line there', () => {
    const rules = RULES.replace('effect: read', 'effect: maybe');
    const made = connectorFromForm(form(rules));
    if (made.text === null) throw new Error(JSON.stringify(made.problems));
    const parsed = parseConnectorFile(made.text);
    const problem = parsed.problems.find((p) => p.path.endsWith('/effect'))!;
    const line = rules.split('\n').findIndex((l) => l.includes('effect: maybe')) + 1;
    expect(problem.line! - made.rulesFrom + 1).toBe(line);
  });

  test('refuses YAML that does not parse, keys that are not rules, and an API nothing calls', () => {
    expect(connectorFromForm(form('tools: [\n')).problems[0]).toMatchObject({ path: '/rules' });
    expect(connectorFromForm(form(`auth: {}\n${RULES}`)).problems[0]).toMatchObject({
      path: '/rules',
      line: 1,
      message: expect.stringContaining('auth is not part of a rule template'),
    });
    const extra = form();
    extra.apis.push({ name: 'spare', openapi: 'https://x.example/o.json', sha256: 'a'.repeat(64) });
    expect(connectorFromForm(extra).problems).toEqual([
      expect.objectContaining({ path: '/apis/1', message: expect.stringContaining('spare') }),
    ]);
  });
});

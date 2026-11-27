import { describe, expect, test } from 'vite-plus/test';
import { checkConnectorFile, MAX_FILE_CHARS, parseConnectorFile } from '../src/index.ts';
import { todoistFile, todoistText } from './helpers.ts';

describe('reading a connector file', () => {
  test('reads the Todoist reference file', () => {
    const parsed = parseConnectorFile(todoistText);
    expect(parsed.problems).toEqual([]);
    expect(parsed.file?.name).toBe('@embassys/todoist');
    expect(parsed.file?.tools.map((t) => t.name)).toEqual(['list_tasks', 'add_task']);
  });

  test('reads JSON, which is YAML too', () => {
    expect(parseConnectorFile(JSON.stringify(todoistFile())).problems).toEqual([]);
  });

  test('a problem names its place in the file and its line', () => {
    const text = todoistText.replace('effect: read', 'effect: maybe');
    const { problems } = parseConnectorFile(text);
    const line = text.split('\n').findIndex((l) => l.includes('effect: maybe')) + 1;
    expect(problems).toContainEqual({
      path: '/tools/0/effect',
      line,
      message: 'Instance does not match any of ["read","write"].',
    });
  });

  test('an unknown field is named once, on its own line', () => {
    const text = todoistText.replace('    effect: read\n', '    effect: read\n    steps: []\n');
    const { problems } = parseConnectorFile(text);
    const line = text.split('\n').findIndex((l) => l.includes('steps: []')) + 1;
    expect(problems).toEqual([{ path: '/tools/0/steps', line, message: 'is not a field here' }]);
  });

  test('a known entry of a map that fails is reported where it fails, not as unknown', () => {
    const text = todoistText.replace(
      'description: What the task is }',
      'description: What the task is, wrong: 1 }',
    );
    const { problems } = parseConnectorFile(text);
    expect(problems.map((p) => p.path)).not.toContain('/tools/1/input/title');
  });

  test('YAML errors, duplicate keys and aliases are refused', () => {
    expect(parseConnectorFile('name: [unclosed').problems[0]).toMatchObject({ line: 1 });
    expect(parseConnectorFile('a: 1\na: 2\n').problems[0]?.message).toMatch(/unique/i);
    const aliased = parseConnectorFile('x: &a [1]\ny: *a\n');
    expect(aliased.file).toBeNull();
    expect(aliased.problems.length).toBeGreaterThan(0);
  });

  test('a file longer than the limit is refused before it is read', () => {
    expect(parseConnectorFile('#'.repeat(MAX_FILE_CHARS + 1)).problems).toEqual([
      { path: '', message: `is longer than ${MAX_FILE_CHARS} characters` },
    ]);
  });

  test('sign-in problems are about the way of signing in the file names', () => {
    const file = todoistFile() as unknown as { auth: Record<string, unknown> };
    delete file.auth.tokenUrl;
    expect(checkConnectorFile(file).problems).toEqual([
      { path: '/auth', message: expect.stringContaining('tokenUrl') },
    ]);
  });
});

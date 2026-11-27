// Run by no-code-generation.test.ts under `node --disallow-code-generation-from-strings`.
import { readFileSync } from 'node:fs';
import { testContext } from '@embassys/connector-sdk/testing';
import * as z from 'zod';
import { compileConnector, importApi, parseConnectorFile } from '../../src/index.ts';

// Zod compiles faster parsers with `new Function` where it can; under this flag it must not try.
z.config({ jitless: true });

let refused = false;
try {
  // oxlint-disable-next-line no-implied-eval -- showing the flag refuses it is the point.
  new Function('return 1')();
} catch {
  refused = true;
}

const here = new URL('./', import.meta.url);
const parsed = parseConnectorFile(readFileSync(new URL('todoist.connector.yaml', here), 'utf8'));
if (!parsed.file) throw new Error(JSON.stringify(parsed.problems));
const imported = await importApi(
  'todoist',
  parsed.file.apis.todoist!,
  new Uint8Array(readFileSync(new URL('todoist-openapi.json', here))),
);
if (!imported.api) throw new Error(JSON.stringify(imported.problems));
const compiled = compileConnector(parsed.file, { todoist: imported.api });
if (!compiled.connector) throw new Error(JSON.stringify(compiled.problems));

const tasks = [
  { id: 't1', content: 'a', priority: 1, labels: [], due: null, added_at: null, checked: false, is_deleted: false },
  { id: 't2', content: 'b', priority: 2, labels: [], due: { date: '2026-10-24' }, added_at: null, checked: false, is_deleted: false },
  { id: 't3', content: 'c', priority: 3, labels: ['x'], due: null, added_at: null, checked: false, is_deleted: false },
];
const fetch = async () =>
  new Response(JSON.stringify({ results: tasks, next_cursor: null }), {
    headers: { 'content-type': 'application/json' },
  });
const list = compiled.connector.capabilities[0]!;
const output = (await list.run(testContext({ settings: {}, fetch }), list.input.parse({ project_id: 'p' }))) as {
  records: { id: string }[];
};

console.log(
  JSON.stringify({
    refused,
    problems: compiled.problems,
    tools: compiled.connector.tools.map((t) => t.tool.name),
    records: output.records.map((r) => r.id),
  }),
);

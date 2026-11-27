/**
 * Cloudflare Workers refuse code made from strings (`eval`, `new Function`),
 * and so must everything that reads and runs a connector file: the YAML
 * parser, the schema validator, CEL and zod. This runs the whole pipeline in a
 * Node that refuses it the same way.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';

test('reads, compiles and runs a connector file without making code from strings', () => {
  const script = fileURLToPath(new URL('./fixtures/pipeline.ts', import.meta.url));
  const output = execFileSync(
    process.execPath,
    ['--disallow-code-generation-from-strings', script],
    {
      encoding: 'utf8',
    },
  );
  expect(JSON.parse(output)).toEqual({
    // The flag is on: code from a string throws.
    refused: true,
    problems: [],
    tools: ['list_tasks', 'add_task'],
    records: ['t1', 't2', 't3'],
  });
});

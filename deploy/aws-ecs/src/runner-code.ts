/**
 * The setup runner's code for Lambda (`./setup-runner.ts`), made at synthesis
 * without a bundler: Node removes the TypeScript types, and the result, which
 * imports only the AWS SDK the Lambda runtime has, is written as `index.mjs`
 * to a folder named after its content, so the asset changes only when the
 * code does.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SOURCE = new URL('./setup-runner.ts', import.meta.url);

export function setupRunnerCode(): string {
  const code = stripTypeScriptTypes(readFileSync(SOURCE, 'utf8'));
  const digest = createHash('sha256').update(code).digest('hex').slice(0, 16);
  const folder = join(tmpdir(), `embassy-setup-runner-${digest}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'index.mjs'), code);
  return folder;
}

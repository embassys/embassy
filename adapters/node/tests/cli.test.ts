/**
 * The image's commands: no argument is the server, each one-off command
 * prints its message or what to fix, and an unknown one says what there is.
 */
import { expect, test } from 'vite-plus/test';
import { command } from '../src/cli.ts';

function output() {
  const lines: string[] = [];
  return { lines, out: { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) } };
}

test('no argument starts the server', async () => {
  expect(await command([], {}, output().out)).toBe('serve');
});

test('a one-off command without its settings names them and fails', async () => {
  const { lines, out } = output();
  expect(await command(['setup-database'], {}, out)).toBe(1);
  expect(await command(['run-jobs'], {}, out)).toBe(1);
  expect(await command(['pause-service', 'google_gmail'], {}, out)).toBe(1);
  expect(lines).toEqual([
    expect.stringContaining('DATABASE_ADMIN_URL'),
    expect.stringContaining('EMBASSY_JOBS_URL'),
    expect.stringContaining('DATABASE_URL'),
  ]);
});

test('an unknown command lists the commands', async () => {
  const { lines, out } = output();
  expect(await command(['migrate'], {}, out)).toBe(2);
  expect(lines[0]).toContain('setup-database, run-jobs');
});

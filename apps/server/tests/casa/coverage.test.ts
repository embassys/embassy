/**
 * Every CASA AL1 test case has its row in docs/casa.md, and every test file a
 * row names holds a suite for that case: removing a CASA test, or adding a row
 * without one, fails here.
 */
import { describe, expect, test } from 'vite-plus/test';
import { exists, list, readText } from './files.ts';

/** The 48 test cases of CASA AL1, as the assessment numbers them. */
const CASA_IDS = [
  '1.1.1',
  '1.1.2',
  '1.1.3',
  '1.2.1',
  '1.3.1',
  '1.3.2',
  '1.3.3',
  '1.3.4',
  '2.1.1',
  '2.2.1',
  '2.2.2',
  '2.2.3',
  '2.3.1',
  '2.3.2',
  '2.3.3',
  '2.3.4',
  '2.4.1',
  '3.1.1',
  '3.1.2',
  '3.1.3',
  '3.1.4',
  '3.1.5',
  '3.1.6',
  '3.2.1',
  '3.2.2',
  '3.3.1',
  '4.1.1',
  '4.1.2',
  '4.1.3',
  '4.1.4',
  '5.1.1',
  '5.1.2',
  '5.1.3',
  '5.1.4',
  '5.1.5',
  '5.1.6',
  '5.1.7',
  '5.1.8',
  '5.1.9',
  '5.1.10',
  '5.2.1',
  '6.1.1',
  '6.2.1',
  '6.3.1',
  '6.4.1',
  '6.5.1',
  '6.6.1',
  '6.7.1',
];
/** The cases only the deployment or outside checks cover: Embassy has no code for them. */
const NOT_EMBASSY = ['4.1.1', '6.1.1', '6.4.1'];

interface Row {
  id: string;
  files: string[];
}

/** The table's rows: the ID and the Embassy test files named in its third column. */
function rows(): Row[] {
  return readText('docs/casa.md')
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .filter((cells) => /^\d+\.\d+\.\d+$/.test(cells[1] ?? ''))
    .map((cells) => ({
      id: cells[1]!,
      files: [...(cells[3] ?? '').matchAll(/`([^`]+\.test\.ts)`/g)].map((match) => match[1]!),
    }));
}

/** The CASA IDs of the suites in a test file, each named `CASA <id> <title>`. */
function suiteIds(file: string): string[] {
  return [...readText(file).matchAll(/describe\(\s*['"`]CASA (\d+\.\d+\.\d+) /g)].map(
    (match) => match[1]!,
  );
}

/** Every file with CASA suites: the server's CASA folder and the web app's CASA tests. */
function suiteFiles(): string[] {
  const casa = list('apps/server/tests/casa')
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `apps/server/tests/casa/${name}`);
  const web = list('apps/web/tests')
    .filter((name) => name.startsWith('casa') && name.endsWith('.test.ts'))
    .map((name) => `apps/web/tests/${name}`);
  return [...casa, ...web].filter((file) => suiteIds(file).length > 0);
}

describe('the CASA table', () => {
  test('has exactly the 48 test cases, once each, in order', () => {
    expect(CASA_IDS).toHaveLength(48);
    expect(rows().map((row) => row.id)).toEqual(CASA_IDS);
  });

  test('names Embassy tests for every case but those Embassy has no code for', () => {
    const without = rows()
      .filter((row) => row.files.length === 0)
      .map((row) => row.id);
    expect(without).toEqual(NOT_EMBASSY);
  });

  test('every file a row names has a suite for that case', () => {
    const missing = rows().flatMap(({ id, files }) =>
      files.flatMap((file) => {
        if (!exists(file)) return [`CASA ${id}: ${file} does not exist`];
        return suiteIds(file).includes(id) ? [] : [`CASA ${id}: no suite in ${file}`];
      }),
    );
    expect(missing).toEqual([]);
  });

  test('every CASA suite is a known case, and its row names its file', () => {
    const named = new Map(rows().map((row) => [row.id, row.files]));
    const stray = suiteFiles().flatMap((file) =>
      suiteIds(file).flatMap((id) => {
        if (!CASA_IDS.includes(id)) return [`${file}: CASA ${id} is no CASA AL1 test case`];
        return named.get(id)?.includes(file) ? [] : [`${file}: CASA ${id} is not in its row`];
      }),
    );
    expect(stray).toEqual([]);
  });
});

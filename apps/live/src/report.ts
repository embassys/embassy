/**
 * Writes the run's report: one matrix table per provider, the agent cases with
 * pass^k, and the failed runs. When a Claude key is set, each failed agent run
 * gets a short note on what went wrong; the note helps a reader and never
 * changes a result.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import {
  clients,
  providers,
  type Cell,
  type CellStatus,
  type Feature,
  type ProviderId,
} from './matrix.ts';
import type { CaseSummary, Scored } from './score.ts';

export interface ReportInput {
  outDir: string;
  runId: string;
  date: Date;
  targets: ProviderId[];
  missing: string[];
  notes: string[];
  cells: Cell[];
  features: Feature[];
  summaries: CaseSummary[];
  failures: Scored[];
  /** Claude settings for the failure notes; leave out for none. */
  explainer?: { apiKey: string; model: string } | undefined;
}

const MAX_EXPLAINED = 6;

const icon: Record<CellStatus, string> = {
  pass: '✅ pass',
  fail: '❌ fail',
  skip: '⏭️ skip',
  manual: '🧑 manual',
  planned: '🗓️ planned',
};

/** Keeps a table cell on one line. */
const cellText = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export function matrixTables(cells: Cell[], features: Feature[]): string {
  const sections: string[] = [];
  for (const provider of providers) {
    const own = cells.filter((cell) => cell.provider === provider.id);
    if (!own.length) continue;
    const counts = Object.entries(
      own.reduce<Record<string, number>>((acc, cell) => {
        acc[cell.status] = (acc[cell.status] ?? 0) + 1;
        return acc;
      }, {}),
    )
      .map(([status, n]) => `${n} ${status}`)
      .join(', ');
    const rows = own.map((cell) => {
      const feature = features.find((f) => f.id === cell.feature)?.title ?? cell.feature;
      const client = clients.find((c) => c.id === cell.client)?.title ?? cell.client;
      return `| ${cellText(feature)} | ${cellText(client)} | ${icon[cell.status]} | ${cellText(cell.detail)} |`;
    });
    sections.push(
      [
        `### ${provider.title}`,
        '',
        counts,
        '',
        '| Feature | Client | Result | Detail |',
        '| --- | --- | --- | --- |',
        ...rows,
      ].join('\n'),
    );
  }
  return sections.join('\n\n');
}

function caseTable(summaries: CaseSummary[]): string {
  if (!summaries.length) return 'No agent cases ran.';
  return [
    '| Agent | Model | Case | Passed | pass^k |',
    '| --- | --- | --- | --- | --- |',
    ...summaries.map(
      (s) =>
        `| ${s.agent} | ${s.model} | ${s.caseId} | ${s.passed}/${s.valid}${s.invalid ? ` (+${s.invalid} invalid)` : ''} | ${s.allPassed ? '✅' : '❌'} |`,
    ),
  ].join('\n');
}

async function explain(
  explainer: NonNullable<ReportInput['explainer']>,
  failure: Scored,
): Promise<string> {
  const client = new Anthropic({ apiKey: explainer.apiKey });
  try {
    const response = await client.messages.create({
      model: explainer.model,
      max_tokens: 1000,
      system:
        'You review a failed test of an assistant that reads a calendar through an MCP tool. ' +
        'In two or three plain sentences, say what most likely went wrong: the tool call, the tool result, or the answer. ' +
        'Do not suggest fixes you cannot support from the transcript.',
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            failedChecks: failure.checks.filter((check) => !check.pass),
            toolCalls: failure.transcript.toolCalls.map((call) => ({
              ...call,
              output: call.output.slice(0, 2000),
            })),
            answer: failure.transcript.answer.slice(0, 2000),
          }),
        },
      ],
    });
    return response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join(' ')
      .trim();
  } catch (error) {
    return `(no note: ${error instanceof Error ? error.message : String(error)})`;
  }
}

async function failureSection(input: ReportInput): Promise<string> {
  if (!input.failures.length) return 'None.';
  const parts: string[] = [];
  for (const [index, failure] of input.failures.entries()) {
    const failed = failure.checks.filter((check) => !check.pass);
    const lines = [
      `### ${failure.transcript.agent} · ${failure.caseId}`,
      '',
      ...failed.map((check) => `- ${check.name}: ${cellText(check.detail) || '(empty)'}`),
      '',
      `Answer: ${cellText(failure.transcript.answer.slice(0, 400)) || '(empty)'}`,
    ];
    if (input.explainer && index < MAX_EXPLAINED) {
      lines.push(
        '',
        `Note (by ${input.explainer.model}, not scored): ${await explain(input.explainer, failure)}`,
      );
    }
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}

export async function writeReport(input: ReportInput): Promise<string> {
  const failedCells = input.cells.filter((cell) => cell.status === 'fail').length;
  const body = [
    `# Live run ${input.runId}`,
    '',
    `${input.date.toISOString()} · targets: ${input.targets.join(', ')} · ${failedCells ? `${failedCells} failed cell(s)` : 'no failures'}`,
    '',
    'The matrix is defined in `apps/live/src/matrix.ts` and described in `docs/test-matrix.md`. ' +
      'Manual cells are checked in the real apps with `docs/app-check.md`. ' +
      'Transcripts are in `transcripts.json`; card screenshots in `cards/`.',
    '',
    ...(input.missing.length
      ? ['Not configured, so skipped:', '', ...input.missing.map((m) => `- ${m}`), '']
      : []),
    ...(input.notes.length ? ['Notes:', '', ...input.notes.map((n) => `- ${n}`), ''] : []),
    '## Matrix',
    '',
    matrixTables(input.cells, input.features),
    '',
    '## Agent cases',
    '',
    'A case passes (pass^k) only when every valid run passed. Invalid runs (rate limits, provider errors) are left out.',
    '',
    caseTable(input.summaries),
    '',
    '## Failed agent runs',
    '',
    await failureSection(input),
    '',
  ].join('\n');
  const path = join(input.outDir, 'report.md');
  await writeFile(path, body);
  return path;
}

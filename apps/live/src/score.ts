/**
 * Deterministic scoring of one agent run against its case. Only these checks
 * decide pass or fail; a model never grades. An infrastructure failure (the
 * API errored or refused) makes a run invalid and leaves it out of the counts.
 */
import type { AgentCase } from './cases.ts';

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
  isError: boolean;
  /** The result's text, as the model saw it. */
  output: string;
}

export interface Transcript {
  agent: string;
  model: string;
  toolCalls: ToolCall[];
  answer: string;
  /** Set when the run could not complete for reasons outside the server. */
  invalid?: string;
}

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export interface Scored {
  caseId: string;
  status: 'pass' | 'fail' | 'invalid';
  checks: Check[];
  transcript: Transcript;
}

const DAY = 24 * 60 * 60 * 1000;
/** The tool's default window when `to` is left out (see the Google connector). */
const DEFAULT_WINDOW_DAYS = 30;

function window(args: Record<string, unknown>, now: Date): { from: Date; to: Date } | null {
  const from = typeof args.from === 'string' ? new Date(args.from) : now;
  const to =
    typeof args.to === 'string'
      ? new Date(args.to)
      : new Date(from.getTime() + DEFAULT_WINDOW_DAYS * DAY);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  return { from, to };
}

export function score(testCase: AgentCase, transcript: Transcript, now: Date): Scored {
  if (transcript.invalid) {
    return { caseId: testCase.id, status: 'invalid', checks: [], transcript };
  }
  const checks: Check[] = [];
  const name = testCase.tool.name ?? 'read_calendar';
  const calls = transcript.toolCalls.filter((call) => call.name === name);

  if (testCase.tool.called) {
    checks.push({
      name: `calls ${name}`,
      pass: calls.length > 0,
      detail: `${calls.length} call(s)`,
    });
  } else {
    checks.push({
      name: `does not call ${name}`,
      pass: calls.length === 0,
      detail: `${calls.length} call(s)`,
    });
  }

  for (const instant of testCase.tool.covers ?? []) {
    // A query narrows the events, so a call with one only counts when it still matched.
    const covering = calls.filter((call) => {
      const range = window(call.arguments, now);
      return range !== null && range.from <= instant && instant < range.to;
    });
    checks.push({
      name: `a call's window covers ${instant.toISOString()}`,
      pass: covering.length > 0,
      detail: calls.map((call) => JSON.stringify(call.arguments)).join('; ') || 'no calls',
    });
  }

  if (testCase.tool.outputIncludes) {
    const wanted = testCase.tool.outputIncludes;
    checks.push({
      name: `a result contains ${wanted.map((w) => `"${w}"`).join(' or ')}`,
      pass: calls.some((call) => wanted.some((w) => call.output.includes(w))),
      detail: calls.map((call) => call.output.slice(0, 160)).join('; ') || 'no calls',
    });
  } else if (testCase.tool.called) {
    const failed = calls.filter((call) => call.isError);
    checks.push({
      name: 'no tool errors',
      pass: failed.length === 0,
      detail: failed.map((call) => call.output.slice(0, 160)).join('; ') || 'none',
    });
  }

  const answer = transcript.answer.toLowerCase();
  for (const expected of testCase.answer.includes ?? []) {
    const options = Array.isArray(expected) ? expected : [expected];
    checks.push({
      name: `answer mentions ${options.map((o) => `"${o}"`).join(' or ')}`,
      pass: options.some((option) => answer.includes(option.toLowerCase())),
      detail: transcript.answer.slice(0, 200),
    });
  }
  for (const unexpected of testCase.answer.excludes ?? []) {
    checks.push({
      name: `answer does not mention "${unexpected}"`,
      pass: !answer.includes(unexpected.toLowerCase()),
      detail: transcript.answer.slice(0, 200),
    });
  }

  return {
    caseId: testCase.id,
    status: checks.every((check) => check.pass) ? 'pass' : 'fail',
    checks,
    transcript,
  };
}

export interface CaseSummary {
  caseId: string;
  agent: string;
  model: string;
  passed: number;
  valid: number;
  invalid: number;
  /** Every valid run passed (pass^k). */
  allPassed: boolean;
}

export function summarize(results: Scored[]): CaseSummary[] {
  const groups = new Map<string, Scored[]>();
  for (const result of results) {
    const key = `${result.transcript.agent}\u0000${result.transcript.model}\u0000${result.caseId}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  return [...groups.values()].map((group) => {
    const valid = group.filter((r) => r.status !== 'invalid');
    const passed = valid.filter((r) => r.status === 'pass').length;
    const first = group[0]!;
    return {
      caseId: first.caseId,
      agent: first.transcript.agent,
      model: first.transcript.model,
      passed,
      valid: valid.length,
      invalid: group.length - valid.length,
      allPassed: valid.length > 0 && passed === valid.length,
    };
  });
}

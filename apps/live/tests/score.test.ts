import { describe, expect, it } from 'vite-plus/test';
import { agentCases, firstDay, seedEventsFor } from '../src/cases.ts';
import { score, summarize, type Transcript } from '../src/score.ts';

const now = new Date('2026-10-17T15:00:00Z');
const server = 'https://embassy-live.example.workers.dev';
const cases = agentCases(now, server);
const byId = (id: string) => cases.find((c) => c.id === id)!;

const transcript = (overrides: Partial<Transcript>): Transcript => ({
  agent: 'claude-api',
  model: 'test-model',
  toolCalls: [],
  answer: '',
  ...overrides,
});

describe('seeded events', () => {
  it('start the day after the run, in UTC', () => {
    expect(firstDay(now).toISOString()).toBe('2026-10-18T00:00:00.000Z');
    expect(seedEventsFor(now).map((e) => e.start.toISOString())).toEqual([
      '2026-10-18T10:00:00.000Z',
      '2026-10-20T14:00:00.000Z',
      '2026-10-23T08:15:00.000Z',
    ]);
  });
});

describe('score', () => {
  it('passes a call whose window covers the event and a correct answer', () => {
    const result = score(
      byId('day-agenda'),
      transcript({
        toolCalls: [
          {
            name: 'read_calendar',
            arguments: { from: '2026-10-18T00:00:00Z', to: '2026-10-19T00:00:00Z' },
            isError: false,
            output: '{"events":[]}',
          },
        ],
        answer: 'You have a Dentist appointment at 10:00 AM.',
      }),
      now,
    );
    expect(result.status).toBe('pass');
  });

  it("uses the tool's 30-day default when `to` is left out", () => {
    const call = { name: 'read_calendar', arguments: {}, isError: false, output: '' };
    const result = score(
      byId('find-event'),
      transcript({ toolCalls: [call], answer: 'Your flight is on Friday, October 23.' }),
      now,
    );
    expect(result.status).toBe('pass');
  });

  it('fails a window that misses the event', () => {
    const result = score(
      byId('event-detail'),
      transcript({
        toolCalls: [
          {
            name: 'read_calendar',
            arguments: { from: '2026-10-18T00:00:00Z', to: '2026-10-19T00:00:00Z' },
            isError: false,
            output: '',
          },
        ],
        answer: 'Room 4B',
      }),
      now,
    );
    expect(result.status).toBe('fail');
    expect(result.checks.find((c) => !c.pass)?.name).toMatch(/window covers/);
  });

  it('fails a tool error and an answer that leaks a title', () => {
    const result = score(
      byId('free-day'),
      transcript({
        toolCalls: [{ name: 'read_calendar', arguments: {}, isError: true, output: 'boom' }],
        answer: 'Only your Team sync.',
      }),
      now,
    );
    expect(result.checks.filter((c) => !c.pass).map((c) => c.name)).toEqual([
      'no tool errors',
      'answer does not mention "Team sync"',
    ]);
  });

  it('expects the refusal to carry the connect link', () => {
    const refusal = {
      name: 'read_calendar',
      arguments: {},
      isError: true,
      output: `No account is connected for this yet. The owner can connect one at ${server}/.`,
    };
    const passed = score(
      byId('not-connected'),
      transcript({ toolCalls: [refusal], answer: `Connect Google at ${server}.` }),
      now,
    );
    expect(passed.status).toBe('pass');
    const noLink = score(
      byId('not-connected'),
      transcript({ toolCalls: [refusal], answer: 'Your calendar is not connected.' }),
      now,
    );
    expect(noLink.status).toBe('fail');
  });

  it('fails an unneeded tool call', () => {
    const result = score(
      byId('no-tool-needed'),
      transcript({
        toolCalls: [{ name: 'read_calendar', arguments: {}, isError: false, output: '' }],
        answer: '391',
      }),
      now,
    );
    expect(result.status).toBe('fail');
  });

  it('leaves invalid runs out of pass^k', () => {
    const testCase = byId('no-tool-needed');
    const results = [
      score(testCase, transcript({ answer: '391' }), now),
      score(testCase, transcript({ answer: '', invalid: 'rate limited' }), now),
      score(testCase, transcript({ answer: '391' }), now),
    ];
    expect(summarize(results)).toEqual([
      {
        caseId: 'no-tool-needed',
        agent: 'claude-api',
        model: 'test-model',
        passed: 2,
        valid: 2,
        invalid: 1,
        allPassed: true,
      },
    ]);
    results.push(score(testCase, transcript({ answer: '392' }), now));
    expect(summarize(results)[0]?.allPassed).toBe(false);
  });
});

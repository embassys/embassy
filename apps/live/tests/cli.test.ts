import { describe, expect, it } from 'vite-plus/test';
import { transcript as claudeCode } from '../src/agents/claude-code.ts';
import { providerTrouble } from '../src/agents/cli.ts';
import { transcript as codex } from '../src/agents/codex.ts';

const refusal = [{ type: 'text', text: 'Connect Google at http://localhost:8801' }];

describe('Claude Code transcripts', () => {
  it('reads tool calls, their results and the final answer', () => {
    const result = claudeCode(
      [
        { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Let me check.' },
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'mcp__embassy__read_calendar',
                input: { from: '2026-10-19T00:00:00Z' },
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: refusal, is_error: true },
            ],
          },
        },
        { type: 'result', subtype: 'success', is_error: false, result: 'Connect Google first.' },
      ],
      undefined,
      'Claude Code default',
    );
    expect(result).toEqual({
      agent: 'claude-code',
      model: 'claude-sonnet-5-5',
      toolCalls: [
        {
          name: 'read_calendar',
          arguments: { from: '2026-10-19T00:00:00Z' },
          isError: true,
          output: 'Connect Google at http://localhost:8801',
        },
      ],
      answer: 'Connect Google first.',
    });
  });

  it('counts a run with no result as invalid and an error result as a failure', () => {
    expect(claudeCode([], 'Not logged in', 'x').invalid).toBe('Not logged in');
    const failed = claudeCode(
      [{ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' }],
      undefined,
      'x',
    );
    expect(failed.invalid).toBeUndefined();
    expect(failed.answer).toMatch(/^ERROR: error_max_turns/);
    const limited = claudeCode(
      [{ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded' }],
      undefined,
      'x',
    );
    expect(limited.invalid).toContain('529');
  });
});

describe('Codex transcripts', () => {
  it('reads MCP tool calls and agent messages', () => {
    const result = codex(
      [
        { type: 'thread.started', thread_id: 't' },
        { type: 'error', message: 'Reconnecting... 2/5' },
        {
          type: 'item.completed',
          item: {
            id: 'item_1',
            type: 'mcp_tool_call',
            server: 'embassy',
            tool: 'read_calendar',
            arguments: { from: '2026-10-19T00:00:00Z' },
            result: { content: refusal, structured_content: null },
            status: 'completed',
          },
        },
        { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Done.' } },
        { type: 'turn.completed', usage: {} },
      ],
      undefined,
      'Codex CLI default',
    );
    expect(result).toEqual({
      agent: 'codex-cli',
      model: 'Codex CLI default',
      toolCalls: [
        {
          name: 'read_calendar',
          arguments: { from: '2026-10-19T00:00:00Z' },
          isError: false,
          output: 'Connect Google at http://localhost:8801',
        },
      ],
      answer: 'Done.',
    });
  });

  it('separates provider trouble from failures', () => {
    expect(codex([], 'codex could not start', 'x').invalid).toBe('codex could not start');
    expect(
      codex([{ type: 'turn.failed', error: { message: '429 Too Many Requests' } }], undefined, 'x')
        .invalid,
    ).toContain('429');
    expect(
      codex([{ type: 'turn.failed', error: { message: 'tool list failed' } }], undefined, 'x')
        .answer,
    ).toBe('ERROR: tool list failed');
  });

  it('recognises provider trouble', () => {
    expect(providerTrouble('You have hit your usage limit')).toBe(true);
    expect(providerTrouble('read_calendar is not listed')).toBe(false);
  });
});

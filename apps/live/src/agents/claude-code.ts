/**
 * Asks Claude Code in print mode: its own MCP client connects to the server's
 * `/mcp` from this machine, so it can test a local server too. It uses the
 * sign-in Claude Code already has here (a claude.ai account or a key).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transcript, ToolCall } from '../score.ts';
import type { AskOptions } from './agent.ts';
import { contentText, providerTrouble, runCli } from './cli.ts';

const SERVER = 'embassy';
const PREFIX = `mcp__${SERVER}__`;

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export function claudeCodeAgent(model: string | undefined) {
  const label = model ?? 'Claude Code default';
  return {
    id: 'claude-code' as const,
    model: label,
    local: true,
    async ask({ question, mcpUrl, accessToken, system }: AskOptions): Promise<Transcript> {
      // An empty working directory, so no project instructions reach the model.
      const dir = await mkdtemp(join(tmpdir(), 'embassy-claude-code-'));
      try {
        const config = join(dir, 'mcp.json');
        await writeFile(
          config,
          JSON.stringify({
            mcpServers: {
              [SERVER]: {
                type: 'http',
                url: mcpUrl,
                headers: { Authorization: `Bearer ${accessToken}` },
              },
            },
          }),
          { mode: 0o600 },
        );
        const env = { ...process.env };
        // Set inside a Claude Code session; the child is a separate, top-level run.
        delete env.CLAUDECODE;
        const run = await runCli(
          'claude',
          [
            '--print',
            '--output-format',
            'stream-json',
            '--verbose',
            '--no-session-persistence',
            '--setting-sources',
            '',
            '--strict-mcp-config',
            '--mcp-config',
            config,
            '--tools',
            '',
            '--allowedTools',
            `mcp__${SERVER}`,
            '--append-system-prompt',
            system,
            ...(model ? ['--model', model] : []),
          ],
          { env, input: question, cwd: dir },
        );
        return transcript(run.events, run.failed ?? (run.code ? run.stderr : undefined), label);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Reads Claude Code's stream-json events into a transcript. Exported for tests. */
export function transcript(
  events: Record<string, unknown>[],
  failure: string | undefined,
  label: string,
): Transcript {
  let model = label;
  const toolCalls: ToolCall[] = [];
  const pending = new Map<string, ToolCall>();
  const text: string[] = [];
  let result: Record<string, unknown> | undefined;
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') {
      model = event.model;
    } else if (event.type === 'assistant' || event.type === 'user') {
      const content = (event.message as { content?: unknown } | undefined)?.content;
      for (const block of Array.isArray(content) ? (content as Block[]) : []) {
        if (block.type === 'tool_use') {
          const call: ToolCall = {
            name: (block.name ?? '').replace(PREFIX, ''),
            arguments: block.input ?? {},
            isError: false,
            output: '',
          };
          if (block.id) pending.set(block.id, call);
          toolCalls.push(call);
        } else if (block.type === 'tool_result') {
          const call = block.tool_use_id ? pending.get(block.tool_use_id) : undefined;
          if (call) {
            call.isError = Boolean(block.is_error);
            call.output = contentText(block.content);
          }
        } else if (block.type === 'text' && event.type === 'assistant' && block.text) {
          text.push(block.text);
        }
      }
    } else if (event.type === 'result') {
      result = event;
    }
  }
  const agent = 'claude-code';
  if (!result) {
    return {
      agent,
      model,
      toolCalls,
      answer: '',
      invalid: failure ?? 'Claude Code printed no result',
    };
  }
  const answer = typeof result.result === 'string' ? result.result : text.join('\n');
  if (result.is_error || result.subtype !== 'success') {
    const message = `${String(result.subtype)}: ${answer}`;
    if (providerTrouble(message)) return { agent, model, toolCalls, answer: '', invalid: message };
    return { agent, model, toolCalls, answer: `ERROR: ${message}` };
  }
  return { agent, model, toolCalls, answer: answer.trim() };
}

/**
 * Asks Claude through the Messages API's MCP connector: Anthropic's servers
 * connect to the server's `/mcp` with the access token and run the tool calls.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Transcript, ToolCall } from '../score.ts';
import type { AskOptions } from './agent.ts';

const MAX_CONTINUATIONS = 3;

function text(content: string | { text: string }[]): string {
  return typeof content === 'string' ? content : content.map((block) => block.text).join('\n');
}

export function claudeAgent(apiKey: string, model: string) {
  const client = new Anthropic({ apiKey });
  return {
    id: 'claude-api' as const,
    model,
    local: false,
    async ask({ question, mcpUrl, accessToken, system }: AskOptions): Promise<Transcript> {
      const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: question }];
      const toolCalls: ToolCall[] = [];
      const pending = new Map<string, ToolCall>();
      const answer: string[] = [];
      try {
        for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
          const response = await client.beta.messages.create({
            model,
            max_tokens: 16000,
            betas: ['mcp-client-2025-11-20'],
            system,
            messages,
            mcp_servers: [
              { type: 'url', url: mcpUrl, name: 'embassy', authorization_token: accessToken },
            ],
            tools: [{ type: 'mcp_toolset', mcp_server_name: 'embassy' }],
          });
          for (const block of response.content) {
            if (block.type === 'mcp_tool_use') {
              const call: ToolCall = {
                name: block.name,
                arguments: (block.input ?? {}) as Record<string, unknown>,
                isError: false,
                output: '',
              };
              pending.set(block.id, call);
              toolCalls.push(call);
            } else if (block.type === 'mcp_tool_result') {
              const call = pending.get(block.tool_use_id);
              if (call) {
                call.isError = block.is_error;
                call.output = text(block.content);
              }
            } else if (block.type === 'text') {
              answer.push(block.text);
            }
          }
          if (response.stop_reason === 'refusal') {
            return { agent: 'claude-api', model, toolCalls, answer: '', invalid: 'model refusal' };
          }
          if (response.stop_reason !== 'pause_turn') break;
          // A long server-side tool loop pauses; send the turn back to continue it.
          messages.push({ role: 'assistant', content: response.content });
        }
      } catch (error) {
        if (
          error instanceof Anthropic.APIError &&
          (error.status === 429 || (error.status ?? 500) >= 500)
        ) {
          return { agent: 'claude-api', model, toolCalls, answer: '', invalid: error.message };
        }
        if (error instanceof Anthropic.APIConnectionError) {
          return { agent: 'claude-api', model, toolCalls, answer: '', invalid: error.message };
        }
        // Anything else (for example the API could not use the server's MCP endpoint) is a failure.
        const message = error instanceof Error ? error.message : String(error);
        return { agent: 'claude-api', model, toolCalls, answer: `ERROR: ${message}` };
      }
      return { agent: 'claude-api', model, toolCalls, answer: answer.join('\n').trim() };
    },
  };
}

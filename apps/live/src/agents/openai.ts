/**
 * Asks an OpenAI model through the Responses API's remote MCP tool: OpenAI's
 * servers connect to the server's `/mcp` with the access token.
 */
import OpenAI from 'openai';
import type { Transcript, ToolCall } from '../score.ts';
import type { AskOptions } from './agent.ts';

export function openaiAgent(apiKey: string, model: string) {
  const client = new OpenAI({ apiKey });
  return {
    id: 'openai-api' as const,
    model,
    local: false,
    async ask({ question, mcpUrl, accessToken, system }: AskOptions): Promise<Transcript> {
      try {
        const response = await client.responses.create({
          model,
          instructions: system,
          input: question,
          tools: [
            {
              type: 'mcp',
              server_label: 'embassy',
              server_url: mcpUrl,
              authorization: accessToken,
              require_approval: 'never',
            },
          ],
        });
        const toolCalls: ToolCall[] = [];
        for (const item of response.output) {
          if (item.type !== 'mcp_call') continue;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(item.arguments || '{}') as Record<string, unknown>;
          } catch {
            args = { unparsed: item.arguments };
          }
          toolCalls.push({
            name: item.name,
            arguments: args,
            isError: Boolean(item.error),
            output: item.output ?? (item.error ? JSON.stringify(item.error) : ''),
          });
        }
        return { agent: 'openai-api', model, toolCalls, answer: response.output_text.trim() };
      } catch (error) {
        if (
          error instanceof OpenAI.APIError &&
          (error.status === 429 || (error.status ?? 500) >= 500)
        ) {
          return { agent: 'openai-api', model, toolCalls: [], answer: '', invalid: error.message };
        }
        if (error instanceof OpenAI.APIConnectionError) {
          return { agent: 'openai-api', model, toolCalls: [], answer: '', invalid: error.message };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { agent: 'openai-api', model, toolCalls: [], answer: `ERROR: ${message}` };
      }
    },
  };
}

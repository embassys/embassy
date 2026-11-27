import type { Transcript } from '../score.ts';

export interface AskOptions {
  question: string;
  mcpUrl: string;
  accessToken: string;
  system: string;
}

/** A real model reached through its provider's own MCP client. */
export interface Agent {
  id: 'claude-api' | 'openai-api' | 'claude-code' | 'codex-cli';
  model: string;
  /**
   * Whether the MCP client runs on this machine (a CLI) and so can reach a
   * local server; the APIs connect from their providers' servers.
   */
  local: boolean;
  ask(options: AskOptions): Promise<Transcript>;
}

/** What the assistant is told, as a chat app would: the date and the owner's time zone. */
export function systemPrompt(now: Date): string {
  return (
    `Today is ${now.toISOString().slice(0, 10)} and the time is ${now.toISOString().slice(11, 16)} UTC. ` +
    "The user's time zone is UTC. Use the embassy tools for anything about the user's calendar."
  );
}

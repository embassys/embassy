/**
 * Starts a coding-agent CLI in its non-interactive mode and collects the JSON
 * lines it prints. The CLI uses whatever sign-in it already has on this
 * machine; the runner never handles its credentials.
 */
import { spawn } from 'node:child_process';

/** A CLI run that takes longer than this is stopped and counted invalid. */
export const CLI_TIMEOUT_MS = 5 * 60_000;

export interface CliRun {
  /** Each stdout line that parsed as a JSON object, in order. */
  events: Record<string, unknown>[];
  code: number | null;
  stderr: string;
  /** Set when the CLI could not start or ran out of time. */
  failed?: string;
}

export function runCli(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input?: string; cwd: string },
): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const events: Record<string, unknown>[] = [];
    let buffered = '';
    let stderr = '';
    let failed: string | undefined;
    const timer = setTimeout(() => {
      failed = `${command} did not finish within ${CLI_TIMEOUT_MS / 1000}s`;
      child.kill('SIGTERM');
    }, CLI_TIMEOUT_MS);
    const take = (line: string) => {
      if (!line.trim().startsWith('{')) return;
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Not an event (a log line that happens to start with a brace).
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      lines.forEach(take);
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (error) => {
      failed = `${command} could not start: ${error.message}`;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      take(buffered);
      resolve({ events, code, stderr: stderr.trim().slice(-2000), failed });
    });
    child.stdin.end(options.input ?? '');
  });
}

/** A tool result's text, from MCP content blocks or a plain string. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && 'text' in block ? String(block.text) : '',
    )
    .join('\n');
}

/** Whether an error looks like the provider's side (rate limit, overload, outage). */
export function providerTrouble(message: string): boolean {
  return /\b(429|5\d\d)\b|rate.?limit|overloaded|usage limit/i.test(message);
}

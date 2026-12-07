/**
 * Asks OpenAI's Codex CLI with `codex exec`: its own MCP client connects to
 * the server's `/mcp` from this machine, so it can test a local server too. It
 * uses the sign-in Codex already has here (a ChatGPT account or a key).
 */
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transcript, ToolCall } from '../score.ts';
import type { AskOptions } from './agent.ts';
import { contentText, providerTrouble, runCli } from './cli.ts';

const SERVER = 'embassy';
const TOKEN_VARIABLE = 'EMBASSY_LIVE_MCP_TOKEN';

/** A TOML string for a `--config` value. */
const toml = (value: string) => JSON.stringify(value);

/**
 * Prepares an isolated `CODEX_HOME` containing only `auth.json` (if present),
 * so user skills, plugins, hooks, memories and personal MCP configs cannot
 * leak into live eval runs.
 */
export async function prepareCodexHome(
  baseDir: string,
  sourceHome = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
): Promise<string> {
  const isolated = join(baseDir, 'codex-home');
  await mkdir(isolated, { recursive: true, mode: 0o700 });
  try {
    await copyFile(join(sourceHome, 'auth.json'), join(isolated, 'auth.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return isolated;
}

/** Builds the isolated `codex exec` argument list for a single live eval turn. */
export function codexArgs(mcpUrl: string, system: string, model: string | undefined): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--disable',
    'apps',
    '--sandbox',
    'read-only',
    '--config',
    'approval_policy="never"',
    '--config',
    `developer_instructions=${toml(system)}`,
    '--config',
    `mcp_servers.${SERVER}.url=${toml(mcpUrl)}`,
    '--config',
    `mcp_servers.${SERVER}.bearer_token_env_var=${toml(TOKEN_VARIABLE)}`,
    // The approval a person would give in the app, given up front.
    '--config',
    `mcp_servers.${SERVER}.default_tools_approval_mode="approve"`,
    ...(model ? ['--model', model] : []),
    '-',
  ];
}

export function codexAgent(model: string | undefined) {
  const label = model ?? 'Codex CLI default';
  return {
    id: 'codex-cli' as const,
    model: label,
    local: true,
    async ask({ question, mcpUrl, accessToken, system }: AskOptions): Promise<Transcript> {
      // An empty working directory and isolated CODEX_HOME, so no project
      // instructions, user skills or personal connectors reach the model.
      const dir = await mkdtemp(join(tmpdir(), 'embassy-codex-'));
      try {
        const codexHome = await prepareCodexHome(dir);
        const run = await runCli('codex', codexArgs(mcpUrl, system, model), {
          env: { ...process.env, CODEX_HOME: codexHome, [TOKEN_VARIABLE]: accessToken },
          input: question,
          cwd: dir,
        });
        return transcript(run.events, run.failed ?? (run.code ? run.stderr : undefined), label);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

interface Item {
  type?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: unknown };
  error?: { message?: string } | null;
  status?: string;
  text?: string;
}

/** Reads `codex exec --json` events into a transcript. Exported for tests. */
export function transcript(
  events: Record<string, unknown>[],
  failure: string | undefined,
  model: string,
): Transcript {
  const agent = 'codex-cli';
  const toolCalls: ToolCall[] = [];
  const messages: string[] = [];
  let failed: string | undefined;
  let completed = false;
  for (const event of events) {
    if (event.type === 'item.completed') {
      const item = (event.item ?? {}) as Item;
      if (item.type === 'mcp_tool_call') {
        if (item.server && item.server !== SERVER) {
          failed = `unexpected MCP server called: ${item.server}`;
          continue;
        }
        toolCalls.push({
          name: item.tool ?? '',
          arguments:
            item.arguments && typeof item.arguments === 'object'
              ? (item.arguments as Record<string, unknown>)
              : {},
          isError: Boolean(item.error) || item.status === 'failed',
          output: item.error?.message ?? contentText(item.result?.content),
        });
      } else if (item.type === 'agent_message' && item.text) {
        messages.push(item.text);
      }
    } else if (event.type === 'turn.failed') {
      failed = (event.error as { message?: string } | undefined)?.message ?? 'turn failed';
    } else if (event.type === 'turn.completed') {
      completed = true;
    }
    // `error` events report retries Codex recovers from; `turn.failed` is the one that ends it.
  }
  if (failed) {
    if (providerTrouble(failed)) return { agent, model, toolCalls, answer: '', invalid: failed };
    return { agent, model, toolCalls, answer: `ERROR: ${failed}` };
  }
  if (!completed) {
    return {
      agent,
      model,
      toolCalls,
      answer: '',
      invalid: failure ?? 'Codex did not finish the turn',
    };
  }
  return { agent, model, toolCalls, answer: messages.join('\n').trim() };
}

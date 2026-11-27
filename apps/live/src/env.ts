/**
 * The live runner's settings, from environment variables only. Real values live
 * in a password manager and reach the run through something like
 * `op run --env-file .env.live.1password -- …` (a copy of `.env.live.example`,
 * which lists the names, kept out of git).
 * Each group is optional: whatever is missing is skipped and reported.
 */
import * as z from 'zod';

const optional = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

const schema = z.object({
  LIVE_GOOGLE_CLIENT_ID: optional,
  LIVE_GOOGLE_CLIENT_SECRET: optional,
  LIVE_GOOGLE_REFRESH_TOKEN: optional,
  LIVE_GOOGLE_REFRESH_TOKEN_2: optional,
  LIVE_MICROSOFT_CLIENT_ID: optional,
  LIVE_MICROSOFT_CLIENT_SECRET: optional,
  LIVE_MICROSOFT_REFRESH_TOKEN: optional,
  LIVE_MICROSOFT_SEND: optional,
  ANTHROPIC_API_KEY: optional,
  LIVE_CLAUDE_MODEL: optional,
  OPENAI_API_KEY: optional,
  LIVE_OPENAI_MODEL: optional,
  LIVE_CLOUDFLARE_PROFILE: optional,
  LIVE_CLI_AGENTS: optional,
  LIVE_CLAUDE_CODE_MODEL: optional,
  LIVE_CODEX_MODEL: optional,
  LIVE_RUNS: optional,
});

/** Coding-agent CLIs the run may start; each uses its own sign-in on this machine. */
export const CLI_AGENTS = ['claude-code', 'codex-cli'] as const;
export type CliAgentId = (typeof CLI_AGENTS)[number];

export interface LiveEnv {
  google?: { clientId: string; clientSecret: string; refreshToken: string } | undefined;
  /** The second test account, the other person, on the same OAuth client. */
  google2?: { refreshToken: string } | undefined;
  /** The Microsoft (Outlook.com) test account and its Entra app (D181). */
  microsoft?:
    | {
        clientId: string;
        clientSecret: string;
        refreshToken: string;
        /** Whether the run sends mail with send_email (`LIVE_MICROSOFT_SEND=1`); off by default. */
        send: boolean;
      }
    | undefined;
  claude?: { apiKey: string; model: string } | undefined;
  openai?: { apiKey: string; model: string } | undefined;
  /** CLIs to ask, each with a model when one is set; otherwise the CLI's own default. */
  cli: Partial<Record<CliAgentId, { model: string | undefined }>>;
  /** A Wrangler auth profile for the Cloudflare test account (`wrangler auth create`). */
  cloudflareProfile?: string | undefined;
  /** How many times each agent case runs. */
  runs: number;
  missing: string[];
}

/** The default Claude model; override with LIVE_CLAUDE_MODEL. */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

export function readEnv(source: Record<string, string | undefined> = process.env): LiveEnv {
  const env = schema.parse(source);
  const missing: string[] = [];
  const google =
    env.LIVE_GOOGLE_CLIENT_ID && env.LIVE_GOOGLE_CLIENT_SECRET && env.LIVE_GOOGLE_REFRESH_TOKEN
      ? {
          clientId: env.LIVE_GOOGLE_CLIENT_ID,
          clientSecret: env.LIVE_GOOGLE_CLIENT_SECRET,
          refreshToken: env.LIVE_GOOGLE_REFRESH_TOKEN,
        }
      : undefined;
  if (!google) missing.push('Google test account (LIVE_GOOGLE_*)');
  const google2 =
    google && env.LIVE_GOOGLE_REFRESH_TOKEN_2
      ? { refreshToken: env.LIVE_GOOGLE_REFRESH_TOKEN_2 }
      : undefined;
  if (!google2) missing.push('Second Google test account (LIVE_GOOGLE_REFRESH_TOKEN_2)');
  const microsoft =
    env.LIVE_MICROSOFT_CLIENT_ID &&
    env.LIVE_MICROSOFT_CLIENT_SECRET &&
    env.LIVE_MICROSOFT_REFRESH_TOKEN
      ? {
          clientId: env.LIVE_MICROSOFT_CLIENT_ID,
          clientSecret: env.LIVE_MICROSOFT_CLIENT_SECRET,
          refreshToken: env.LIVE_MICROSOFT_REFRESH_TOKEN,
          send: env.LIVE_MICROSOFT_SEND === '1',
        }
      : undefined;
  if (!microsoft) missing.push('Microsoft test account (LIVE_MICROSOFT_*)');
  const claude = env.ANTHROPIC_API_KEY
    ? { apiKey: env.ANTHROPIC_API_KEY, model: env.LIVE_CLAUDE_MODEL ?? DEFAULT_CLAUDE_MODEL }
    : undefined;
  if (!claude) missing.push('Claude API (ANTHROPIC_API_KEY)');
  const openai =
    env.OPENAI_API_KEY && env.LIVE_OPENAI_MODEL
      ? { apiKey: env.OPENAI_API_KEY, model: env.LIVE_OPENAI_MODEL }
      : undefined;
  if (!openai) missing.push('OpenAI API (OPENAI_API_KEY and LIVE_OPENAI_MODEL)');
  const cli: LiveEnv['cli'] = {};
  for (const name of (env.LIVE_CLI_AGENTS ?? '').split(',').map((n) => n.trim())) {
    if (!name) continue;
    if (!(CLI_AGENTS as readonly string[]).includes(name))
      throw new Error(`LIVE_CLI_AGENTS: unknown CLI "${name}"; use ${CLI_AGENTS.join(', ')}`);
    cli[name as CliAgentId] = {
      model: name === 'claude-code' ? env.LIVE_CLAUDE_CODE_MODEL : env.LIVE_CODEX_MODEL,
    };
  }
  if (!Object.keys(cli).length) missing.push('Claude Code and Codex CLI (LIVE_CLI_AGENTS)');
  const runs = Number(env.LIVE_RUNS ?? '3');
  if (!Number.isInteger(runs) || runs < 1) throw new Error('LIVE_RUNS must be a positive integer');
  return {
    google,
    google2,
    microsoft,
    claude,
    openai,
    cli,
    cloudflareProfile: env.LIVE_CLOUDFLARE_PROFILE,
    runs,
    missing,
  };
}

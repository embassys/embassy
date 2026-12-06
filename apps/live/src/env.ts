/**
 * The live runner's settings, from environment variables only. Real values live
 * in a password manager or CI secret store and reach the run through env vars
 * (e.g. `op run --env-file .env.live.1password -- …`).
 * Each group is optional: whatever is missing is skipped and reported.
 */
import * as z from 'zod';
import { parseServiceAccount, type GoogleAuthConfig } from './google.ts';
import { isOrganizationalTenant } from './microsoft.ts';
import type { TodoistTokenStoreConfig } from './token-store.ts';

const optional = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

const schema = z.object({
  LIVE_GOOGLE_CLIENT_ID: optional,
  LIVE_GOOGLE_CLIENT_SECRET: optional,
  LIVE_GOOGLE_REFRESH_TOKEN: optional,
  LIVE_GOOGLE_REFRESH_TOKEN_2: optional,
  LIVE_GOOGLE_SERVICE_ACCOUNT_JSON: optional,
  LIVE_GOOGLE_SUBJECT: optional,
  LIVE_GOOGLE_SUBJECT_2: optional,
  LIVE_MICROSOFT_CLIENT_ID: optional,
  LIVE_MICROSOFT_CLIENT_SECRET: optional,
  LIVE_MICROSOFT_REFRESH_TOKEN: optional,
  LIVE_MICROSOFT_TENANT: optional,
  LIVE_MICROSOFT_SEND: optional,
  LIVE_TODOIST_CLIENT_ID: optional,
  LIVE_TODOIST_CLIENT_SECRET: optional,
  LIVE_TODOIST_REFRESH_TOKEN: optional,
  LIVE_TODOIST_TOKEN_FILE: optional,
  LIVE_TODOIST_1PASSWORD_ITEM: optional,
  LIVE_TODOIST_1PASSWORD_VAULT: optional,
  LIVE_TODOIST_1PASSWORD_FIELD: optional,
  LIVE_TODOIST_KEYCHAIN: optional,
  ANTHROPIC_API_KEY: optional,
  LIVE_CLAUDE_MODEL: optional,
  OPENAI_API_KEY: optional,
  LIVE_OPENAI_MODEL: optional,
  CLOUDFLARE_API_TOKEN: optional,
  CLOUDFLARE_ACCOUNT_ID: optional,
  LIVE_CLOUDFLARE_PROFILE: optional,
  LIVE_CENTRAL_API_KEY: optional,
  LIVE_CENTRAL_URL: optional,
  LIVE_CENTRAL_NAME_PREFIX: optional,
  LIVE_REAP_MAX_AGE_MINUTES: optional,
  LIVE_CLI_AGENTS: optional,
  LIVE_CLAUDE_CODE_MODEL: optional,
  LIVE_CODEX_MODEL: optional,
  LIVE_RUNS: optional,
});

/** Coding-agent CLIs the run may start; each uses its own sign-in on this machine. */
export const CLI_AGENTS = ['claude-code', 'codex-cli'] as const;
export type CliAgentId = (typeof CLI_AGENTS)[number];

/** Placeholder OAuth client settings when Google runs via Workspace Service Account DWD. */
const DWD_PLACEHOLDER_CLIENT_ID = 'embassy-live-dwd.apps.googleusercontent.com';
const DWD_PLACEHOLDER_CLIENT_SECRET = 'embassy-live-dwd';
const CENTRAL_PREFIX = /^[a-z][a-z0-9-]{0,14}$/;

export type CloudflareAuth =
  | { mode: 'api-token'; apiToken: string; accountId: string }
  | { mode: 'profile'; profile: string };

export interface TodoistEnv {
  clientId: string;
  clientSecret: string;
  tokenStore: TodoistTokenStoreConfig;
}

export interface CentralEnv {
  apiKey: string;
  url?: string | undefined;
  namePrefix: string;
}

export interface LiveEnv {
  google?: GoogleAuthConfig | undefined;
  /** The second test account, the other person, for two-person and cross-server checks. */
  google2?: GoogleAuthConfig | undefined;
  /** The Microsoft (M365 / Entra tenant or personal Outlook.com) test account and Entra app. */
  microsoft?:
    | {
        clientId: string;
        clientSecret: string;
        refreshToken: string;
        tenant?: string | undefined;
        /** Whether the run sends mail with send_email (defaults on for org tenants, off for Outlook.com). */
        send: boolean;
      }
    | undefined;
  /** Todoist test account and pluggable rotating token store. */
  todoist?: TodoistEnv | undefined;
  /** Pre-provisioned Central API key for autonomous two-server federation. */
  central?: CentralEnv | undefined;
  claude?: { apiKey: string; model: string } | undefined;
  openai?: { apiKey: string; model: string } | undefined;
  /** CLIs to ask, each with a model when one is set; otherwise the CLI's own default. */
  cli: Partial<Record<CliAgentId, { model: string | undefined }>>;
  /** Cloudflare authentication: pure env vars (`api-token`) preferred over legacy Wrangler profile. */
  cloudflareAuth?: CloudflareAuth | undefined;
  /** Legacy Wrangler profile name (deprecated in favour of CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID). */
  cloudflareProfile?: string | undefined;
  /** Age threshold in minutes for the automatic leftover reaper (default 60). */
  reapMaxAgeMinutes: number;
  /** How many times each agent case runs. */
  runs: number;
  missing: string[];
}

/** The default Claude model; override with LIVE_CLAUDE_MODEL. */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

export function readEnv(source: Record<string, string | undefined> = process.env): LiveEnv {
  const env = schema.parse(source);
  const missing: string[] = [];

  if (Boolean(env.CLOUDFLARE_API_TOKEN) !== Boolean(env.CLOUDFLARE_ACCOUNT_ID)) {
    throw new Error(
      'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set together for Cloudflare env-var auth',
    );
  }
  const cloudflareAuth: CloudflareAuth | undefined =
    env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
      ? {
          mode: 'api-token',
          apiToken: env.CLOUDFLARE_API_TOKEN,
          accountId: env.CLOUDFLARE_ACCOUNT_ID,
        }
      : env.LIVE_CLOUDFLARE_PROFILE
        ? { mode: 'profile', profile: env.LIVE_CLOUDFLARE_PROFILE }
        : undefined;

  if (env.LIVE_GOOGLE_SERVICE_ACCOUNT_JSON && !env.LIVE_GOOGLE_SUBJECT) {
    throw new Error('LIVE_GOOGLE_SUBJECT is required when LIVE_GOOGLE_SERVICE_ACCOUNT_JSON is set');
  }

  let google: GoogleAuthConfig | undefined;
  let google2: GoogleAuthConfig | undefined;
  if (env.LIVE_GOOGLE_SERVICE_ACCOUNT_JSON && env.LIVE_GOOGLE_SUBJECT) {
    const serviceAccount = parseServiceAccount(env.LIVE_GOOGLE_SERVICE_ACCOUNT_JSON);
    const clientId = env.LIVE_GOOGLE_CLIENT_ID ?? DWD_PLACEHOLDER_CLIENT_ID;
    const clientSecret = env.LIVE_GOOGLE_CLIENT_SECRET ?? DWD_PLACEHOLDER_CLIENT_SECRET;
    google = {
      mode: 'service-account',
      serviceAccount,
      subject: env.LIVE_GOOGLE_SUBJECT,
      clientId,
      clientSecret,
    };
    if (env.LIVE_GOOGLE_SUBJECT_2) {
      google2 = {
        mode: 'service-account',
        serviceAccount,
        subject: env.LIVE_GOOGLE_SUBJECT_2,
        clientId,
        clientSecret,
      };
    }
  } else if (
    env.LIVE_GOOGLE_CLIENT_ID &&
    env.LIVE_GOOGLE_CLIENT_SECRET &&
    env.LIVE_GOOGLE_REFRESH_TOKEN
  ) {
    google = {
      mode: 'oauth',
      clientId: env.LIVE_GOOGLE_CLIENT_ID,
      clientSecret: env.LIVE_GOOGLE_CLIENT_SECRET,
      refreshToken: env.LIVE_GOOGLE_REFRESH_TOKEN,
    };
    if (env.LIVE_GOOGLE_REFRESH_TOKEN_2) {
      google2 = {
        mode: 'oauth',
        clientId: env.LIVE_GOOGLE_CLIENT_ID,
        clientSecret: env.LIVE_GOOGLE_CLIENT_SECRET,
        refreshToken: env.LIVE_GOOGLE_REFRESH_TOKEN_2,
      };
    }
  }

  if (!google) {
    missing.push('Google test account (LIVE_GOOGLE_SERVICE_ACCOUNT_JSON or LIVE_GOOGLE_*)');
  }
  if (!google2) {
    missing.push(
      'Second Google test account (LIVE_GOOGLE_SUBJECT_2 or LIVE_GOOGLE_REFRESH_TOKEN_2)',
    );
  }

  const microsoft =
    env.LIVE_MICROSOFT_CLIENT_ID &&
    env.LIVE_MICROSOFT_CLIENT_SECRET &&
    env.LIVE_MICROSOFT_REFRESH_TOKEN
      ? {
          clientId: env.LIVE_MICROSOFT_CLIENT_ID,
          clientSecret: env.LIVE_MICROSOFT_CLIENT_SECRET,
          refreshToken: env.LIVE_MICROSOFT_REFRESH_TOKEN,
          tenant: env.LIVE_MICROSOFT_TENANT,
          send:
            env.LIVE_MICROSOFT_SEND === '1'
              ? true
              : env.LIVE_MICROSOFT_SEND === '0'
                ? false
                : isOrganizationalTenant(env.LIVE_MICROSOFT_TENANT),
        }
      : undefined;
  if (!microsoft) missing.push('Microsoft test account (LIVE_MICROSOFT_*)');

  let todoistStore: TodoistTokenStoreConfig | undefined;
  if (env.LIVE_TODOIST_TOKEN_FILE) {
    todoistStore = {
      backend: 'file',
      path: env.LIVE_TODOIST_TOKEN_FILE,
      seedToken: env.LIVE_TODOIST_REFRESH_TOKEN,
    };
  } else if (env.LIVE_TODOIST_1PASSWORD_ITEM) {
    todoistStore = {
      backend: '1password',
      item: env.LIVE_TODOIST_1PASSWORD_ITEM,
      vault: env.LIVE_TODOIST_1PASSWORD_VAULT,
      field: env.LIVE_TODOIST_1PASSWORD_FIELD ?? 'refresh_token',
      seedToken: env.LIVE_TODOIST_REFRESH_TOKEN,
    };
  } else if (env.LIVE_TODOIST_KEYCHAIN) {
    todoistStore = {
      backend: 'keychain',
      service: env.LIVE_TODOIST_KEYCHAIN,
      seedToken: env.LIVE_TODOIST_REFRESH_TOKEN,
    };
  } else if (env.LIVE_TODOIST_REFRESH_TOKEN) {
    todoistStore = { backend: 'env', token: env.LIVE_TODOIST_REFRESH_TOKEN };
  }

  const todoist: TodoistEnv | undefined =
    env.LIVE_TODOIST_CLIENT_ID && env.LIVE_TODOIST_CLIENT_SECRET && todoistStore
      ? {
          clientId: env.LIVE_TODOIST_CLIENT_ID,
          clientSecret: env.LIVE_TODOIST_CLIENT_SECRET,
          tokenStore: todoistStore,
        }
      : undefined;
  if (!todoist) missing.push('Todoist test account (LIVE_TODOIST_*)');

  if (env.LIVE_CENTRAL_URL && !URL.canParse(env.LIVE_CENTRAL_URL)) {
    throw new Error('LIVE_CENTRAL_URL must be a valid URL');
  }
  const namePrefix = (env.LIVE_CENTRAL_NAME_PREFIX ?? 'emb-live').toLowerCase();
  if (!CENTRAL_PREFIX.test(namePrefix)) {
    throw new Error(
      'LIVE_CENTRAL_NAME_PREFIX must start with a lowercase letter and contain at most 15 [a-z0-9-] characters',
    );
  }
  const central: CentralEnv | undefined = env.LIVE_CENTRAL_API_KEY
    ? {
        apiKey: env.LIVE_CENTRAL_API_KEY,
        url: env.LIVE_CENTRAL_URL,
        namePrefix,
      }
    : undefined;
  if (!central) missing.push('Staging Central federation (LIVE_CENTRAL_API_KEY)');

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
  const reapMaxAgeMinutes = Number(env.LIVE_REAP_MAX_AGE_MINUTES ?? '60');
  if (!Number.isInteger(reapMaxAgeMinutes) || reapMaxAgeMinutes < 0) {
    throw new Error('LIVE_REAP_MAX_AGE_MINUTES must be a non-negative integer');
  }

  return {
    google,
    google2,
    microsoft,
    todoist,
    central,
    claude,
    openai,
    cli,
    cloudflareAuth,
    cloudflareProfile: cloudflareAuth?.mode === 'profile' ? cloudflareAuth.profile : undefined,
    reapMaxAgeMinutes,
    runs,
    missing,
  };
}

/**
 * Fixed settings (D66, "headless"): a server whose every setting comes from
 * its deployment, for a deployment that is set up by code rather than by a
 * person. The deployment gives `createEmbassy` an `EmbassySettings`, written
 * in code or read from the environment by `settingsFromEnv` (with
 * `EMBASSY_HEADLESS=1`), and the server writes its settings row from it each
 * time it starts, so an empty database starts ready. There is no setup page,
 * admin page or admin API: people join by signing in with the deployment's
 * sign-in provider, which anyone it verifies may do, and passwords are off.
 * Without `EMBASSY_HEADLESS`, none of these variables may be set.
 *
 * The row stays the store, so everything that reads settings is unchanged.
 * What the deployment cannot give is kept from the row: the federation
 * signing key, made once, and the Public or Private choice central pushes;
 * services an operator pauses are kept beside it (D77).
 */
import {
  appleShapeProblem,
  DEFAULT_OIDC_SCOPES,
  DEFAULT_TRUSTED_ASSISTANTS,
  type OidcSettings,
  type SocialSignIns,
} from '@embassys/auth';
import { generatePrivateText } from '@embassys/central';
import { WRITE_REVIEW_MINUTES } from '@embassys/core';
import type { AnyConnectorPlugin, ConnectorPlugin } from '@embassys/connector-sdk';
import type { MailChoice } from '@embassys/mail';
import type { Brand } from '@embassys/contracts';
import * as z from 'zod';
import { brandProblems } from './brand.ts';
import { ConnectorPlugins, defaultConnectors } from './connectors.ts';
import { DEFAULT_LIMITS, LIMIT_NAMES, MAX_LIMIT, type LimitSettings } from './default-limiter.ts';
import {
  AGENT_CLIENT_IDS_MAX,
  limitVariable,
  initialSettings,
  publicUrl,
  sameSettings,
  SETTING_FIELDS,
  SettingsConflict,
  validSetting,
  type CustomConnectors,
  type Settings,
  type ServerSettings,
} from './settings.ts';
import { StartProblem } from './start-problem.ts';

/**
 * A server's settings, fixed by its deployment (D66): what the admin page
 * sets on a server that has one. Only `publicUrl` and a way to sign in
 * (`oidc`, `google` or `apple`) are required.
 */
export interface EmbassySettings {
  /** The server's address, such as `https://embassy.example.com`; HTTP only on localhost. */
  publicUrl: string;
  /** The server's name on pages and in email; the address's host by default. At most 80 characters. */
  serverName?: string | null | undefined;
  /** Who people write to about this server: an email address. */
  contact?: string | null | undefined;
  /** The deployment's own privacy and terms pages (https); the server's own when left out. */
  privacyUrl?: string | null | undefined;
  termsUrl?: string | null | undefined;
  /**
   * The OpenID Connect provider people sign in with (D62); anyone it
   * verifies can make an account. `issuer` exactly as its discovery
   * document gives it, `label` the button's name (up to 40 characters),
   * `scopes` `openid email profile` by default. Required unless `google` or
   * `apple` is given.
   */
  oidc?:
    | {
        issuer: string;
        clientId: string;
        clientSecret: string;
        label: string;
        scopes?: readonly string[] | undefined;
      }
    | null
    | undefined;
  /** Sign-in with Google (D190): the OAuth client's ID and secret; anyone Google verifies can make an account. */
  google?: { clientId: string; clientSecret: string } | null | undefined;
  /**
   * Sign in with Apple (D190): the Services ID, the team ID, and the Sign in
   * with Apple key's ID and `.p8` text; anyone Apple verifies can make an account.
   */
  apple?:
    | {
        clientId: string;
        teamId: string;
        keyId: string;
        privateKey: string;
        /** The apps' bundle IDs, whose own Sign in with Apple button signs in (D250). */
        appIds?: readonly string[] | undefined;
      }
    | null
    | undefined;
  /** Whether people can ask for a sign-in link by email; needs `mail` or `federation`. */
  signInLinks?: boolean | undefined;
  /**
   * Whether people can sign in with a password (D191), off by default; anyone
   * can then make an account with one, once a code by email confirms the
   * address, so it needs `mail` or `federation`. It is a way to sign in.
   */
  passwordSignIn?: boolean | undefined;
  /**
   * Whether people can sign in with an eight-character code by email (D191, D226), which
   * also makes the account of anyone new; needs `mail` or `federation`.
   */
  emailCodes?: boolean | undefined;
  /**
   * Which assistants may sign in (D132): `registration` lets any register
   * itself (off by default), `trusted` lists the hosts whose assistants are
   * trusted (`DEFAULT_TRUSTED_ASSISTANTS` by default) and `trustedOnly`
   * refuses every other assistant that names itself by a URL.
   */
  assistants?:
    | {
        registration?: boolean | undefined;
        trusted?: readonly string[] | undefined;
        trustedOnly?: boolean | undefined;
      }
    | undefined;
  /** Whether agents can ask other agents questions (D259, D260); off by default. */
  agentQuestions?: boolean | undefined;
  /** Whether people may set email and calendar tools to Auto (D264); off by default. */
  autoApproval?: boolean | undefined;
  /**
   * The client IDs of OAuth clients registered here for agents that ask for
   * a client ID instead of registering themselves (D265); the web app's
   * Connect an agent card names each, by its client's name. None by default.
   */
  agentClientIds?: readonly string[] | undefined;
  /** Each connector's settings, by its ID, as its plugin's schema takes them (D109). */
  connectors?: Readonly<Record<string, Record<string, unknown>>> | undefined;
  /** The server's own email provider (`{ provider: 'resend', settings: { apiKey, from } }`); through central when left out. */
  mail?: MailChoice | null | undefined;
  /** Service slugs turned off for everyone, such as `google_gmail` (D43). */
  servicesOff?: readonly string[] | undefined;
  /** How long a held write waits, 10 to 10080 minutes (D57); 1440 by default. */
  writeReviewMinutes?: number | undefined;
  /** Custom connectors (D208): `off` (the default), `approved` or `on`. */
  customConnectors?: CustomConnectors | undefined;
  /** Who reviews custom connectors, by email address (D215); a headless server has no admins to. */
  customReviewers?: readonly string[] | undefined;
  /**
   * The server's name on Embassys central and the owner's API key from its
   * portal; it then joins by itself. `acceptsExternal` is Public (true) or
   * Private, and `signupApproval` `manual` makes new people wait for an
   * admin (D162); each left out keeps what the row has, Private and `auto` at first.
   */
  federation?:
    | {
        name: string;
        apiKey: string;
        acceptsExternal?: boolean | undefined;
        signupApproval?: 'auto' | 'manual' | undefined;
      }
    | null
    | undefined;
  /**
   * The default limiter's numbers and the notification caps (D136), each a
   * whole number, 0 for none; `DEFAULT_LIMITS` for any left out. The default
   * limiter counts only when the deployment passes no `security.throttle`.
   */
  limits?: Partial<LimitSettings> | undefined;
  /**
   * The brand people see (D113). Not stored in the row; `createEmbassy`'s
   * own `brand` option wins field by field.
   */
  brand?: Partial<Brand> | null | undefined;
}

/** The brand's variables (D113), by field; not settings: the row does not keep them. */
const BRAND_VARIABLES: Record<keyof Brand, string> = {
  name: 'EMBASSY_BRAND_NAME',
  description: 'EMBASSY_BRAND_DESCRIPTION',
  wordmark: 'EMBASSY_BRAND_WORDMARK',
  favicon: 'EMBASSY_BRAND_FAVICON',
  stylesheet: 'EMBASSY_BRAND_STYLESHEET',
  appUrl: 'EMBASSY_BRAND_APP_URL',
};

/** The server's own variables, from the settings table and the brand's; the connectors' come from their plugins (D109). */
const SERVER_VARIABLES: readonly string[] = [
  ...SETTING_FIELDS.flatMap((field) => (field.env ? [field.env] : [])),
  ...Object.values(BRAND_VARIABLES),
];

/** Fixed settings, checked, with every default filled in: what the server writes its row from. */
export interface Deployment {
  /** An origin with no trailing slash, such as `https://embassy.example.com`, ready to have a path appended. */
  publicUrl: string;
  serverName: string | null;
  contact: string | null;
  privacyUrl: string | null;
  termsUrl: string | null;
  signInLinks: boolean;
  /** Passwords, and accounts made with one once their address is confirmed (D191). */
  passwordSignIn: boolean;
  /** Codes by email, which also make the account of anyone new (D191). */
  emailCodes: boolean;
  assistants: ServerSettings['assistants'];
  /** Agents asking other agents questions (D259, D260). */
  agentQuestions: boolean;
  /** Email and calendar tools set to Auto (D264). */
  autoApproval: boolean;
  /** Client IDs registered for agents that ask for one (D265). */
  agentClientIds: string[];
  /** The sign-in provider; anyone it verifies can make an account. Null with Google or Apple instead. */
  oidc: OidcSettings | null;
  /** Sign-in with Google and with Apple; anyone they verify can make an account. */
  social: SocialSignIns;
  /** Each connector's settings, by its ID, as its schema took them. */
  connectors: Record<string, Record<string, unknown>>;
  mail: MailChoice | null;
  servicesOff: string[];
  writeReviewMinutes: number;
  customConnectors: CustomConnectors;
  customReviewers: string[];
  /** This server's name on Embassys central, the owner's portal API key, and the choices it gives (D162). */
  federation: {
    name: string;
    apiKey: string;
    acceptsExternal?: boolean | undefined;
    signupApproval?: 'auto' | 'manual' | undefined;
  } | null;
  limits: LimitSettings;
  /** The brand's fields the settings set (D113); a brand the deployment's code gives wins. */
  brand: Partial<Brand> | null;
}

/** What a problem calls a setting, by its path in `EmbassySettings`: a variable, or `settings.<path>`. */
type Namer = (path: string) => string;

const inCode: Namer = (path) => `settings.${path}`;

const SLUG = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * The deployment's settings checked, with the defaults filled in; every
 * problem is named as `name` names the setting, never by its value.
 */
function checkSettings(
  given: EmbassySettings,
  plugins: ConnectorPlugins,
  name: Namer = inCode,
): { deployment: Deployment | null; problems: string[] } {
  const problems: string[] = [];
  const url = publicUrl.safeParse(given.publicUrl ?? '');
  if (!given.publicUrl) problems.push(`${name('publicUrl')} is required in headless mode`);
  else if (!url.success) problems.push(`${name('publicUrl')} ${url.error.issues[0]?.message}`);
  const serverName = given.serverName || null;
  if (serverName && !validSetting('serverName', serverName))
    problems.push(`${name('serverName')} must be at most 80 characters`);
  const contact = given.contact?.toLowerCase() || null;
  if (contact && !validSetting('contact', contact))
    problems.push(`${name('contact')} must be an email address`);
  const https = (path: 'privacyUrl' | 'termsUrl') => {
    const value = given[path] || null;
    if (value && !validSetting(path, value))
      problems.push(`${name(path)} must be an https address`);
    return value;
  };
  const privacyUrl = https('privacyUrl');
  const termsUrl = https('termsUrl');

  // Sign-in: the providers, which anyone they verify may join with, and links.
  // With no admin to invite anyone, the providers are how people join.
  const parts = ['issuer', 'clientId', 'clientSecret', 'label'] as const;
  const both = (names: string[]) => `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  const social: SocialSignIns = { google: null, apple: null };
  if (given.google) {
    const { clientId, clientSecret } = given.google;
    if (!clientId || !clientSecret)
      problems.push(
        `Google sign-in needs ${both([name('google.clientId'), name('google.clientSecret')])}`,
      );
    else if (!validSetting('social.google.clientId', clientId))
      problems.push(`${name('google.clientId')} must be the OAuth client's ID`);
    else social.google = { clientId, clientSecret, signUp: 'open' };
  }
  if (given.apple) {
    const appleParts = ['clientId', 'teamId', 'keyId', 'privateKey'] as const;
    if (appleParts.some((part) => !given.apple?.[part]))
      problems.push(
        `Sign in with Apple needs ${both(appleParts.map((part) => name(`apple.${part}`)))}`,
      );
    else {
      const problem = appleShapeProblem(given.apple);
      if (problem) problems.push(`${name('apple')}: ${problem}`);
      else
        social.apple = {
          ...given.apple,
          signUp: 'open',
          ...(given.apple.appIds?.length ? { appIds: [...given.apple.appIds] } : {}),
        };
    }
  }
  const oidcGiven = parts.some((part) => given.oidc?.[part]);
  if (oidcGiven && parts.some((part) => !given.oidc?.[part]))
    problems.push(`the sign-in provider needs ${both(parts.map((part) => name(`oidc.${part}`)))}`);
  const passwordSignIn = given.passwordSignIn ?? false;
  const emailCodes = given.emailCodes ?? false;
  if (!oidcGiven && !given.google && !given.apple && !passwordSignIn)
    problems.push(
      `headless mode needs a way to sign in: ${both(parts.map((part) => name(`oidc.${part}`)))}, or ${name('google')}, or ${name('apple')}, or ${name('passwordSignIn')}`,
    );
  const issuer = given.oidc?.issuer ?? '';
  if (issuer && !z.url({ protocol: /^https?$/ }).safeParse(issuer).success)
    problems.push(`${name('oidc.issuer')} must be the provider’s issuer address`);
  const label = given.oidc?.label ?? '';
  if (label && !validSetting('oidc.label', label))
    problems.push(`${name('oidc.label')} must be at most 40 characters`);
  const scopes = given.oidc?.scopes?.length ? [...given.oidc.scopes] : DEFAULT_OIDC_SCOPES;
  if (!validSetting('oidc.scopes', scopes))
    problems.push(`${name('oidc.scopes')} must be scopes separated by spaces`);
  const oidc: OidcSettings | null = oidcGiven
    ? {
        issuer,
        clientId: given.oidc?.clientId ?? '',
        clientSecret: given.oidc?.clientSecret ?? '',
        label,
        scopes,
        signUp: 'open',
      }
    : null;
  const signInLinks = given.signInLinks ?? false;
  const assistants = {
    registration: given.assistants?.registration ?? false,
    trusted: [
      ...new Set(
        (given.assistants?.trusted ?? DEFAULT_TRUSTED_ASSISTANTS).map((host) => host.toLowerCase()),
      ),
    ],
    trustedOnly: given.assistants?.trustedOnly ?? false,
  };
  if (!validSetting('assistants.trusted', assistants.trusted))
    problems.push(`${name('assistants.trusted')} must be host names separated by commas`);
  if (assistants.trustedOnly && assistants.trusted.length === 0)
    problems.push(`${name('assistants.trustedOnly')} needs ${name('assistants.trusted')}`);

  // Connectors, each checked by its plugin's schema.
  const connectors: Deployment['connectors'] = {};
  for (const [id, values] of Object.entries(given.connectors ?? {})) {
    if (!plugins.get(id)) {
      problems.push(`${name(`connectors.${id}`)} is not a connector this server offers`);
      continue;
    }
    const settings = checkConnector(plugins, id, values, name, problems);
    if (settings) connectors[id] = settings;
  }
  const servicesOff = [...new Set(given.servicesOff ?? [])];
  if (servicesOff.some((slug) => !SLUG.test(slug)))
    problems.push(`${name('servicesOff')} must be service slugs separated by commas`);

  // Email, held writes and central.
  const mail = given.mail ?? null;
  const minutes = given.writeReviewMinutes ?? WRITE_REVIEW_MINUTES.default;
  if (!validSetting('writeReviewMinutes', minutes))
    problems.push(
      `${name('writeReviewMinutes')} must be a whole number from ${WRITE_REVIEW_MINUTES.min} to ${WRITE_REVIEW_MINUTES.max}`,
    );
  const customConnectors = given.customConnectors ?? 'off';
  if (!validSetting('customConnectors', customConnectors))
    problems.push(`${name('customConnectors')} must be off, approved or on`);
  const customReviewers = [
    ...new Set((given.customReviewers ?? []).map((e) => e.trim().toLowerCase())),
  ];
  if (!validSetting('customReviewers', customReviewers))
    problems.push(`${name('customReviewers')} must be email addresses separated by commas`);
  const agentClientIds = [...new Set((given.agentClientIds ?? []).map((id) => id.trim()))];
  if (!validSetting('agentClientIds', agentClientIds))
    problems.push(
      `${name('agentClientIds')} must be at most ${AGENT_CLIENT_IDS_MAX} client IDs separated by commas`,
    );
  let federation: Deployment['federation'] = null;
  if (given.federation) {
    const federationName = (given.federation.name ?? '').toLowerCase();
    if (!validSetting('federation.name', federationName))
      problems.push(
        `${name('federation.name')} must be 2 to 31 lowercase letters, digits and hyphens, starting with a letter`,
      );
    const apiKey = given.federation.apiKey ?? '';
    if (!apiKey || !validSetting('federation.apiKey', apiKey))
      problems.push(`${name('federation.apiKey')} must be the API key from the Embassys portal`);
    const { acceptsExternal, signupApproval } = given.federation;
    if (signupApproval !== undefined && !validSetting('federation.signupApproval', signupApproval))
      problems.push(`${name('federation.signupApproval')} must be auto or manual`);
    federation = { name: federationName, apiKey, acceptsExternal, signupApproval };
  }
  const brand: Partial<Brand> = Object.fromEntries(
    Object.entries(given.brand ?? {}).filter(([, value]) => value !== undefined),
  );
  problems.push(...brandProblems(brand, (field) => name(`brand.${field}`)));

  const limits: LimitSettings = { ...DEFAULT_LIMITS };
  for (const limit of LIMIT_NAMES) {
    const value = given.limits?.[limit];
    if (value === undefined) continue;
    if (validSetting(`limits.${limit}`, value)) limits[limit] = value;
    else problems.push(`${name(`limits.${limit}`)} must be a whole number from 0 to ${MAX_LIMIT}`);
  }

  for (const path of ['signInLinks', 'passwordSignIn', 'emailCodes'] as const)
    if (given[path] && !mail && !federation)
      problems.push(`${name(path)} needs email: ${name('mail')} or ${name('federation')}`);

  if (problems.length) return { deployment: null, problems };
  return {
    deployment: {
      publicUrl: url.data!,
      serverName,
      contact,
      privacyUrl,
      termsUrl,
      signInLinks,
      passwordSignIn,
      emailCodes,
      assistants,
      agentQuestions: given.agentQuestions ?? false,
      autoApproval: given.autoApproval ?? false,
      agentClientIds,
      oidc,
      social,
      connectors,
      mail,
      servicesOff,
      writeReviewMinutes: minutes,
      customConnectors,
      customReviewers,
      federation,
      limits,
      brand: Object.keys(brand).length ? brand : null,
    },
    problems,
  };
}

/** One connector's settings as its schema takes them, or null with the problems named. */
function checkConnector(
  plugins: ConnectorPlugins,
  id: string,
  values: Record<string, unknown>,
  name: Namer,
  problems: string[],
): Record<string, unknown> | null {
  const parsed = plugins.get(id)!.connector.settings.safeParse(values);
  if (parsed.success) return parsed.data as Record<string, unknown>;
  const fields = plugins.fields(id);
  const given = fields.filter((field) => values[field.name] !== undefined);
  const named = new Set<string>();
  for (const issue of parsed.error.issues) {
    const field = fields.find((f) => f.name === issue.path[0]);
    const setting = name(field ? `connectors.${id}.${field.name}` : `connectors.${id}`);
    if (named.has(setting)) continue;
    named.add(setting);
    problems.push(
      field && values[field.name] === undefined
        ? `${setting} is required with ${given.map((f) => name(`connectors.${id}.${f.name}`)).join(', ')}`
        : `${setting} ${issue.message}`,
    );
  }
  return null;
}

/** The fixed settings for `createEmbassy`, checked; a problem names the setting as `settings.<path>`. */
export function deploymentOf(given: EmbassySettings, plugins: ConnectorPlugins): Deployment {
  const { deployment, problems } = checkSettings(given, plugins);
  if (!deployment) throw new StartProblem(`Invalid settings:\n- ${problems.join('\n- ')}`);
  return deployment;
}

// The environment's variables.

type Env = Record<string, string | undefined>;

/** Fixed settings read from the environment, by the connectors whose variables were read (D109). */
const READ_FROM_ENV = new WeakMap<EmbassySettings, readonly string[]>();

/** The connectors whose variables were read for these settings, when they came from `settingsFromEnv`. */
export function connectorsReadFor(settings: EmbassySettings): readonly string[] | undefined {
  return READ_FROM_ENV.get(settings);
}

/** `a,b , c` as a list, empty entries dropped. */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** `true`, `on` or `1`; `false`, `off` or `0`; else the default, and a problem when set otherwise. */
function flag(env: Env, name: string, fallback: boolean, problems: string[]): boolean {
  const value = env[name]?.toLowerCase();
  if (value === undefined) return fallback;
  if (['true', 'on', '1', 'yes'].includes(value)) return true;
  if (['false', 'off', '0', 'no'].includes(value)) return false;
  problems.push(`${name} must be true or false`);
  return fallback;
}

/** The text of each variable, trimmed; empty counts as unset. */
function textOf(source: Record<string, unknown>, names: readonly string[]): Env {
  const env: Env = {};
  for (const name of ['EMBASSY_HEADLESS', ...names]) {
    const value = source[name];
    if (typeof value === 'string' && value.trim()) env[name] = value.trim();
  }
  return env;
}

/** A schema without what wraps it: optional, nullable, a default. */
function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { innerType?: z.ZodType };
    if (!def.innerType) return current;
    current = def.innerType;
  }
}

/** The variable that sets each setting, by its path in `EmbassySettings`. */
function envNamer(plugins: ConnectorPlugins): Namer {
  const byPath = new Map<string, string>(
    SETTING_FIELDS.flatMap((field) => (field.env ? [[field.path, field.env] as const] : [])),
  );
  byPath.set('mail', 'EMBASSY_RESEND_API_KEY');
  byPath.set('federation', 'EMBASSY_CENTRAL_*');
  // Google and Apple are `google` and `apple` in `EmbassySettings`, under `social` in the row (D190).
  for (const [path, env] of byPath)
    if (path.startsWith('social.')) byPath.set(path.slice('social.'.length), env);
  byPath.set('google', 'EMBASSY_SIGN_IN_GOOGLE_*');
  byPath.set('apple', 'EMBASSY_SIGN_IN_APPLE_*');
  for (const [field, name] of Object.entries(BRAND_VARIABLES)) byPath.set(`brand.${field}`, name);
  for (const plugin of plugins.list) {
    const { id } = plugin.connector;
    byPath.set(`connectors.${id}`, plugin.env ?? id);
    for (const field of plugins.fields(id))
      if (field.env) byPath.set(`connectors.${id}.${field.name}`, field.env);
  }
  return (path) => byPath.get(path) ?? path;
}

/**
 * The settings the variables give when `EMBASSY_HEADLESS` is on, unchecked,
 * and what is wrong with the variables themselves; null when it is off.
 */
function settingsInEnv(
  source: Record<string, unknown>,
  plugins: ConnectorPlugins,
): { settings: EmbassySettings | null; problems: string[] } {
  const variables = [...SERVER_VARIABLES, ...plugins.variables()];
  const env = textOf(source, variables);
  const problems: string[] = [];
  const clash = plugins.variables().filter((name) => SERVER_VARIABLES.includes(name));
  if (clash.length) problems.push(`${clash.join(', ')} are the server's own variables`);
  const headless = flag(env, 'EMBASSY_HEADLESS', false, problems);
  if (!headless) {
    const stray = variables.filter((name) => env[name] !== undefined);
    if (stray.length)
      problems.push(
        `${stray.join(', ')} only apply with EMBASSY_HEADLESS=1; set it or remove them`,
      );
    return { settings: null, problems };
  }

  // Each connector from its plugin's variables: a connector none of whose variables is set is left out.
  const connectors: Record<string, Record<string, unknown>> = {};
  for (const id of plugins.configuredByEnv()) {
    const given = plugins.fields(id).filter((field) => field.env && env[field.env] !== undefined);
    if (!given.length) continue;
    const values: Record<string, unknown> = {};
    for (const field of given) {
      const bare = unwrap(field.schema);
      const text = env[field.env!]!;
      values[field.name] =
        bare instanceof z.ZodBoolean
          ? flag(env, field.env!, false, problems)
          : bare instanceof z.ZodNumber
            ? Number(text)
            : text;
    }
    connectors[id] = values;
  }

  let mail: MailChoice | null = null;
  if (env.EMBASSY_RESEND_API_KEY || env.EMBASSY_MAIL_FROM) {
    if (!env.EMBASSY_RESEND_API_KEY || !env.EMBASSY_MAIL_FROM)
      problems.push('EMBASSY_RESEND_API_KEY and EMBASSY_MAIL_FROM go together');
    mail = {
      provider: 'resend',
      settings: { apiKey: env.EMBASSY_RESEND_API_KEY ?? '', from: env.EMBASSY_MAIL_FROM ?? '' },
    };
  }
  const brand: Partial<Brand> = {};
  for (const [field, name] of Object.entries(BRAND_VARIABLES) as [keyof Brand, string][])
    if (env[name] !== undefined) brand[field] = env[name];

  const settings: EmbassySettings = {
    publicUrl: env.EMBASSY_PUBLIC_URL ?? '',
    serverName: env.EMBASSY_SERVER_NAME ?? null,
    contact: env.EMBASSY_CONTACT ?? null,
    privacyUrl: env.EMBASSY_PRIVACY_URL ?? null,
    termsUrl: env.EMBASSY_TERMS_URL ?? null,
    google:
      env.EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID || env.EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET
        ? {
            clientId: env.EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID ?? '',
            clientSecret: env.EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET ?? '',
          }
        : null,
    apple:
      env.EMBASSY_SIGN_IN_APPLE_CLIENT_ID ||
      env.EMBASSY_SIGN_IN_APPLE_TEAM_ID ||
      env.EMBASSY_SIGN_IN_APPLE_KEY_ID ||
      env.EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY
        ? {
            clientId: env.EMBASSY_SIGN_IN_APPLE_CLIENT_ID ?? '',
            teamId: env.EMBASSY_SIGN_IN_APPLE_TEAM_ID ?? '',
            keyId: env.EMBASSY_SIGN_IN_APPLE_KEY_ID ?? '',
            // A key pasted into one line keeps its line breaks as \n.
            privateKey: (env.EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY ?? '').replaceAll('\\n', '\n'),
            // The apps' bundle IDs, whose own button signs in (D250).
            ...(env.EMBASSY_SIGN_IN_APPLE_APP_IDS
              ? { appIds: list(env.EMBASSY_SIGN_IN_APPLE_APP_IDS) }
              : {}),
          }
        : null,
    oidc: {
      issuer: env.EMBASSY_OIDC_ISSUER ?? '',
      clientId: env.EMBASSY_OIDC_CLIENT_ID ?? '',
      clientSecret: env.EMBASSY_OIDC_CLIENT_SECRET ?? '',
      label: env.EMBASSY_OIDC_LABEL ?? '',
      ...(env.EMBASSY_OIDC_SCOPES
        ? { scopes: env.EMBASSY_OIDC_SCOPES.split(/[\s,]+/).filter(Boolean) }
        : {}),
    },
    signInLinks: flag(env, 'EMBASSY_SIGN_IN_LINKS', false, problems),
    passwordSignIn: flag(env, 'EMBASSY_PASSWORD_SIGN_IN', false, problems),
    emailCodes: flag(env, 'EMBASSY_SIGN_IN_CODES', false, problems),
    assistants: {
      registration: flag(env, 'EMBASSY_ASSISTANT_REGISTRATION', false, problems),
      ...(env.EMBASSY_TRUSTED_ASSISTANTS !== undefined
        ? { trusted: list(env.EMBASSY_TRUSTED_ASSISTANTS) }
        : {}),
      trustedOnly: flag(env, 'EMBASSY_TRUSTED_ASSISTANTS_ONLY', false, problems),
    },
    agentQuestions: flag(env, 'EMBASSY_AGENT_QUESTIONS', false, problems),
    autoApproval: flag(env, 'EMBASSY_AUTO_APPROVAL', false, problems),
    agentClientIds: list(env.EMBASSY_AGENT_CLIENT_IDS),
    connectors,
    mail,
    servicesOff: list(env.EMBASSY_SERVICES_OFF),
    ...(env.EMBASSY_WRITE_REVIEW_MINUTES
      ? { writeReviewMinutes: Number(env.EMBASSY_WRITE_REVIEW_MINUTES) }
      : {}),
    ...(env.EMBASSY_CUSTOM_CONNECTORS
      ? { customConnectors: env.EMBASSY_CUSTOM_CONNECTORS as CustomConnectors }
      : {}),
    ...(env.EMBASSY_CUSTOM_CONNECTOR_REVIEWERS !== undefined
      ? { customReviewers: list(env.EMBASSY_CUSTOM_CONNECTOR_REVIEWERS) }
      : {}),
    limits: Object.fromEntries(
      LIMIT_NAMES.flatMap((limit) => {
        const text = env[limitVariable(limit)];
        return text === undefined ? [] : [[limit, /^\d+$/.test(text) ? Number(text) : NaN]];
      }),
    ),
    federation:
      env.EMBASSY_CENTRAL_NAME || env.EMBASSY_CENTRAL_API_KEY
        ? {
            name: env.EMBASSY_CENTRAL_NAME ?? '',
            apiKey: env.EMBASSY_CENTRAL_API_KEY ?? '',
            ...(env.EMBASSY_CENTRAL_PUBLIC !== undefined
              ? { acceptsExternal: flag(env, 'EMBASSY_CENTRAL_PUBLIC', false, problems) }
              : {}),
            ...(env.EMBASSY_SIGNUP_APPROVAL !== undefined
              ? { signupApproval: env.EMBASSY_SIGNUP_APPROVAL as 'auto' | 'manual' }
              : {}),
          }
        : null,
    brand: Object.keys(brand).length ? brand : null,
  };
  return { settings, problems };
}

/**
 * The fixed settings the environment gives when `EMBASSY_HEADLESS` is on,
 * checked, or null when it is off; every problem is named by its variable,
 * never by its value. The connectors' variables are their plugins' (D109):
 * `defaultConnectors()` unless the deployment gives its own list.
 */
export function readDeployment(
  source: Record<string, unknown>,
  plugins: ConnectorPlugins = new ConnectorPlugins(defaultConnectors()),
): { settings: EmbassySettings | null; deployment: Deployment | null; problems: string[] } {
  const read = settingsInEnv(source, plugins);
  if (!read.settings) return { settings: null, deployment: null, problems: read.problems };
  const checked = checkSettings(read.settings, plugins, envNamer(plugins));
  const problems = [...read.problems, ...checked.problems];
  if (problems.length) return { settings: null, deployment: null, problems };
  // Checked, with the defaults filled in: `createEmbassy` finds them as the variables said.
  // The row keeps Google and Apple under `social`, where settings name them `google` and `apple`.
  const { social, ...checkedRest } = checked.deployment!;
  const settings: EmbassySettings = {
    ...checkedRest,
    google: social.google && {
      clientId: social.google.clientId,
      clientSecret: social.google.clientSecret,
    },
    apple: social.apple && {
      clientId: social.apple.clientId,
      teamId: social.apple.teamId,
      keyId: social.apple.keyId,
      privateKey: social.apple.privateKey,
      ...(social.apple.appIds?.length ? { appIds: social.apple.appIds } : {}),
    },
  };
  READ_FROM_ENV.set(settings, plugins.configuredByEnv());
  return { settings, deployment: checked.deployment, problems };
}

/**
 * The fixed settings `EMBASSY_HEADLESS=1` and the other `EMBASSY_*`
 * variables give (docs/headless.md), for `createEmbassy`'s `settings`, or
 * undefined without `EMBASSY_HEADLESS`, when the admin page sets them.
 * Throws a `StartProblem` naming every variable that is wrong, never its
 * value. `connectors` is the list `createEmbassy` is given, whose plugins'
 * variables are read; `defaultConnectors()` when left out.
 */
export function settingsFromEnv(
  env: Record<string, unknown>,
  connectors?: readonly (AnyConnectorPlugin | ConnectorPlugin)[],
): EmbassySettings | undefined {
  const { settings, problems } = readDeployment(
    env,
    new ConnectorPlugins(connectors ?? defaultConnectors()),
  );
  if (problems.length) throw new StartProblem(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  return settings ?? undefined;
}

// Writing the row.

/**
 * The settings row for `deployment`, keeping from `previous` only what the
 * deployment cannot give: the federation's signing key, and Public or
 * Private and sign-up approval when it gives neither, while the name stays the same.
 */
async function deployedSettings(
  deployment: Deployment,
  previous: ServerSettings | null,
): Promise<ServerSettings> {
  const kept =
    previous?.federation && previous.federation.name === deployment.federation?.name
      ? previous.federation
      : null;
  return {
    ...initialSettings(deployment.publicUrl),
    serverName: deployment.serverName ?? new URL(deployment.publicUrl).host,
    connectors: Object.fromEntries(
      Object.entries(deployment.connectors).map(([id, settings]) => [
        id,
        { settings, project: null },
      ]),
    ),
    mail: deployment.mail,
    oidc: deployment.oidc,
    social: deployment.social,
    // With no admin to invite anyone, whoever signs in may join (D66, D191).
    passwordSignIn: deployment.passwordSignIn,
    emailCodes: deployment.emailCodes,
    emailSignUp: 'open',
    federation: deployment.federation
      ? {
          name: deployment.federation.name,
          apiKey: deployment.federation.apiKey,
          signingKey: kept?.signingKey ?? (await generatePrivateText()),
          acceptsExternal: deployment.federation.acceptsExternal ?? kept?.acceptsExternal ?? false,
          signupApproval: deployment.federation.signupApproval ?? kept?.signupApproval ?? 'auto',
        }
      : null,
    contact: deployment.contact,
    privacyUrl: deployment.privacyUrl,
    termsUrl: deployment.termsUrl,
    servicesOff: deployment.servicesOff,
    signInLinks: deployment.signInLinks,
    writeReviewMinutes: deployment.writeReviewMinutes,
    customConnectors: deployment.customConnectors,
    customReviewers: deployment.customReviewers,
    assistants: deployment.assistants,
    limits: deployment.limits,
    agentQuestions: deployment.agentQuestions,
    autoApproval: deployment.autoApproval,
    agentClientIds: deployment.agentClientIds,
  };
}

/**
 * Writes a deployment's fixed settings into the row (D66), unless it
 * already says the same. Instances starting together may race: the loser
 * reads the winner's row and finds it the same, keeping its signing key.
 * `forgetSignIns` forgets a provider's sign-ins when another provider or
 * client replaces it, or Apple's team changes, as its subjects then name
 * other people (D62, D190).
 */
export async function writeDeployment(
  settings: Settings,
  deployment: Deployment,
  forgetSignIns: (publicUrl: string, providerId: 'oidc' | 'apple') => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await settings.raw();
    const previous = raw === null ? null : await settings.open(raw);
    const next = await deployedSettings(deployment, previous);
    if (previous && sameSettings(previous, next)) return;
    const before = previous?.oidc;
    if (before && (before.issuer !== next.oidc?.issuer || before.clientId !== next.oidc.clientId))
      await forgetSignIns(next.publicUrl, 'oidc');
    // Apple's subjects name people within one developer team; Google's are the same for every client.
    const apple = previous?.social.apple;
    if (apple && apple.teamId !== next.social.apple?.teamId)
      await forgetSignIns(next.publicUrl, 'apple');
    try {
      if (raw === null) {
        if (await settings.create(next)) return;
      } else {
        await settings.update({ raw, settings: previous! }, () => next);
        return;
      }
    } catch (failure) {
      if (!(failure instanceof SettingsConflict)) throw failure;
    }
  }
  throw new Error('the settings kept changing while the deployment wrote them');
}

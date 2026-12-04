/**
 * The settings the admin chooses in the app (D14), kept as one row in the
 * database. Secrets in them (the sign-in provider's client secret, each
 * connector's `secret()` fields, the mail provider's key, the federation
 * signing key) are sealed by the vault, so the row alone reveals none of them.
 *
 * Each connector's settings are kept under `connectors`, by its ID (D110).
 * The row stays one the release before connector plugins reads: Google's
 * client is also written under `google` in that release's shape (its secret
 * sealed as `settings/google`), and `connectors` is a field its schema
 * strips. `connectors.google` is read first, `google` when it is missing
 * (a row that release wrote).
 *
 * Every instance reads the row on each request and rebuilds the server when it
 * changed, so a change on the admin page applies everywhere at once. With a
 * deployment's shared cache the row is read from there for up to a minute, and
 * every write here deletes it (D61); the row is sealed, so the cache never
 * holds a secret in clear. Writes
 * replace the row only while it is unchanged, so two admins saving at the same
 * time cannot overwrite each other's change unnoticed.
 */
import { generatePrivateText, validName } from '@embassys/central';
import {
  ASSISTANT_HOST,
  DEFAULT_TRUSTED_ASSISTANTS,
  type OidcSettings,
  type SocialSignIns,
} from '@embassys/auth';
import { WRITE_REVIEW_MINUTES, type Vault } from '@embassys/core';
import type { MailChoice } from '@embassys/mail';
import type { Cache, SettingsStore } from '@embassys/storage';
import * as z from 'zod';
import { ConnectorPlugins, defaultConnectors } from './connectors.ts';
import {
  DEFAULT_LIMITS,
  LIMIT_NAMES,
  MAX_LIMIT,
  type LimitName,
  type LimitSettings,
} from './default-limiter.ts';
import { consoleLog, messageOf, type Log } from './log.ts';

export const SETTINGS_KEY = 'settings';

/** Where the row is kept in a shared cache, and for how long. */
const CACHE_KEY = 'embassy:settings';
const CACHE_SECONDS = 60;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A bare HTTPS origin; HTTP only on localhost. */
export const publicUrl = z
  .url()
  .transform((value) => value.replace(/\/+$/, ''))
  .refine((value) => {
    const url = new URL(value);
    const local = LOCAL_HOSTS.has(url.hostname);
    return (
      (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      !url.username
    );
  }, 'must be a bare HTTPS address, such as https://embassy.example.com (HTTP only on localhost)');

/**
 * Google's client as the release before connector plugins keeps it (D110),
 * still written beside `connectors.google` so that release can read the row.
 */
const legacyGoogle = z.object({
  clientId: z.string(),
  /** Sealed, bound to `settings/google`. */
  clientSecret: z.string(),
  project: z.string().optional(),
  authorizeUrl: z.string().optional(),
});

/** One connector's entry in the row: its settings, its `secret()` fields sealed, and the guide's project. */
const storedConnector = z.object({
  settings: z.record(z.string(), z.unknown()),
  project: z.string().optional(),
});

/** A limit (D136): a whole number, 0 for none. */
const limit = z.int().min(0).max(MAX_LIMIT);

const stored = z.object({
  version: z.literal(1),
  publicUrl,
  serverName: z.string().min(1).max(80),
  google: legacyGoogle.optional(),
  connectors: z.record(z.string(), storedConnector).optional(),
  mail: z.object({ provider: z.string(), settings: z.string() }).optional(),
  oidc: z
    .object({
      issuer: z.string(),
      clientId: z.string(),
      clientSecret: z.string(),
      label: z.string(),
      scopes: z.array(z.string()),
      signUp: z.enum(['invite', 'open']),
    })
    .optional(),
  /** Sign-in with Google and with Apple (D190), each only once the admin set it up. */
  social: z
    .object({
      google: z
        .object({
          clientId: z.string(),
          clientSecret: z.string(),
          signUp: z.enum(['invite', 'open']),
        })
        .optional(),
      apple: z
        .object({
          clientId: z.string(),
          teamId: z.string(),
          keyId: z.string(),
          privateKey: z.string(),
          signUp: z.enum(['invite', 'open']),
          /** The apps whose own Sign in with Apple button signs in (D250). */
          appIds: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  /** Stored only when the admin turned password sign-in off. */
  passwordSignIn: z.literal(false).optional(),
  federation: z
    .object({
      name: z.string(),
      signingKey: z.string(),
      apiKey: z.string().optional(),
      acceptsExternal: z.boolean().optional(),
      /** Stored only when the owner approves each new person on central's portal. */
      signupApproval: z.literal('manual').optional(),
    })
    .optional(),
  contact: z.string().optional(),
  privacyUrl: z.string().optional(),
  termsUrl: z.string().optional(),
  servicesOff: z.array(z.string()).optional(),
  signInLinks: z.boolean().optional(),
  /** Stored only when on: sign-in with a code by email (D191). */
  emailCodes: z.literal(true).optional(),
  /** Stored only when anyone may make an account by email (D191). */
  emailSignUp: z.literal('open').optional(),
  writeReviewMinutes: z.number().int().optional(),
  /** Stored only when not off: whether people may build and use connectors of their own (D208). */
  customConnectors: z.enum(['approved', 'on']).optional(),
  /** Changed whenever a custom connector does, so every instance builds the server again (D208). */
  customRevision: z.string().optional(),
  /** Stored only when some are named: who reviews custom connectors besides the admins (D215). */
  customReviewers: z.array(z.string()).optional(),
  /** Stored only where it differs from the default: registration off, the default hosts, all allowed. */
  assistants: z
    .object({
      registration: z.literal(true).optional(),
      trusted: z.array(z.string()).optional(),
      trustedOnly: z.literal(true).optional(),
    })
    .optional(),
  /** Stored only where they differ from the defaults (D136). */
  limits: z.partialRecord(z.enum(LIMIT_NAMES), limit).optional(),
  /** Stored only when on: agents asking other agents questions (D259, D260). */
  agentQuestions: z.literal(true).optional(),
  /** Stored only when on: the server approving own agents' low-risk email and calendar calls (D264). */
  autoApproval: z.literal(true).optional(),
  /** Stored only when some are named: client IDs registered for agents that ask for one (D265). */
  agentClientIds: z.array(z.string()).optional(),
});
type Stored = z.infer<typeof stored>;

/** The settings with their secrets opened, as the server uses them. */
export interface ServerSettings {
  publicUrl: string;
  /** Shown on pages and in email; the address's host until the admin names it. */
  serverName: string;
  /**
   * Each connector's settings the admin or the deployment saved, by its ID
   * (D110), with their secrets opened; a connector without an entry is not
   * set up. Only the server's plugins' entries are here.
   */
  connectors: Record<string, ConnectorSettings>;
  /** The self-hoster's own mail provider; null sends through central when federated. */
  mail: MailChoice | null;
  /** The OpenID Connect provider people sign in with (D62); null until the admin adds one. */
  oidc: OidcSettings | null;
  /** Sign-in with Google and with Apple (D190); null for each until the admin sets it up. */
  social: SocialSignIns;
  /** False once the admin turned password sign-in off, which needs a provider. */
  passwordSignIn: boolean;
  /** Who people write to about this server; the first admin's email until the admin sets one. */
  contact: string | null;
  /** The admin's own privacy policy and terms; null serves the server's built-in pages. */
  privacyUrl: string | null;
  termsUrl: string | null;
  /**
   * Present when this server announces itself to Embassys central. `apiKey`
   * is its owner's Embassys API key from the server portal, sent beside the
   * signature on every call to central; null until the admin pastes one.
   * `acceptsExternal` is the owner's Public (true) or Private choice on the
   * portal, which central pushes here; Private until it has. `signupApproval`
   * is whether new people join at once or wait for the owner's approval on
   * the portal (D146); `auto` until central has pushed it.
   */
  federation: {
    name: string;
    signingKey: string;
    apiKey: string | null;
    acceptsExternal: boolean;
    signupApproval: 'auto' | 'manual';
  } | null;
  /**
   * The kinds of data the admin turned off for the whole server, by the client
   * API's slug, such as `google_gmail` (D43).
   */
  servicesOff: string[];
  /**
   * Whether people can ask for a sign-in link by email on the sign-in page.
   * Off until the admin turns it on; it works only while someone sends email.
   */
  signInLinks: boolean;
  /**
   * Whether people can sign in with an eight-character code sent to their
   * address (D191, D226). Off until the admin turns it on; it works only while someone
   * sends email.
   */
  emailCodes: boolean;
  /**
   * Who may make an account with their address (D191): `invite`, only
   * people the server made one for (the default); `open`, anyone, with a
   * code when codes are on or with a password when passwords are, once they
   * confirm the address. It works only while someone sends email.
   */
  emailSignUp: 'invite' | 'open';
  /**
   * How long a write held for someone to confirm waits, in minutes (D57):
   * 10 minutes to 7 days, 24 hours until the admin changes it.
   */
  writeReviewMinutes: number;
  /**
   * Custom connectors (D208): `off`, none (the default, so a new server
   * exposes nothing new until its admin chooses); `approved`, only connectors
   * a reviewer approved can be used and nobody can sign up to build one; `on`,
   * the developer portal, private connectors and review.
   */
  customConnectors: CustomConnectors;
  /** Changed whenever a custom connector is published, approved or suspended; null before any. */
  customRevision: string | null;
  /**
   * The email addresses of the people who review custom connectors besides
   * the server's admins (D215): on a headless server, which has no admins,
   * the only ones. Lower-cased; empty until named.
   */
  customReviewers: string[];
  /**
   * Which assistants may sign in (D132): whether any may register itself
   * (off until the admin turns it on), the hosts whose assistants are trusted
   * (`DEFAULT_TRUSTED_ASSISTANTS` until the admin changes them), and whether
   * only those may sign in.
   */
  assistants: { registration: boolean; trusted: string[]; trustedOnly: boolean };
  /**
   * The default limiter's numbers and Embassy's notification caps (D136),
   * `DEFAULT_LIMITS` until the admin changes them; 0 is none.
   */
  limits: LimitSettings;
  /**
   * Whether agents can ask other agents questions (D259): off until the
   * admin or the deployment turns it on (D260). Off, the server offers none
   * of it: no question tools or events over MCP, no `/v1/questions`, and no
   * agent takes questions.
   */
  agentQuestions: boolean;
  /**
   * Whether a person may set their email and calendar tools to Auto (D264):
   * off until the admin or the deployment turns it on. Off, Auto is not
   * offered and a tool set to it asks each time.
   */
  autoApproval: boolean;
  /**
   * The client IDs of OAuth clients registered on this server for agents
   * that ask for a client ID rather than registering themselves (D265), such
   * as an app that only takes a server address and a client ID. The web app
   * names each, by its client's name, where it says how to connect an agent.
   * Set by the deployment; empty until named.
   */
  agentClientIds: string[];
}

/** The most client IDs `agentClientIds` names (D265). */
export const AGENT_CLIENT_IDS_MAX = 10;

/** The values of the custom connectors switch (D208), off first. */
export const CUSTOM_CONNECTORS = ['off', 'approved', 'on'] as const;
export type CustomConnectors = (typeof CUSTOM_CONNECTORS)[number];

/** A connector's saved settings, as its schema takes them, and its guide's project. */
export interface ConnectorSettings {
  settings: Record<string, unknown>;
  /** The provider project the guide's links open in (for Google, the Cloud project ID). */
  project: string | null;
}

/** One setting: where it is, the variable that sets it on a headless server, and how it is kept. */
export interface SettingField {
  /** Where it is in `ServerSettings`, such as `oidc.clientSecret`. */
  path: string;
  /** The variable a headless deployment sets it with (D66, `./headless.ts`). */
  env?: string;
  /** Sealed in the row by the vault, bound to `settings/<secret>`. */
  secret?: string;
  /** Sealed as one JSON text: an object of secrets, such as the mail provider's. */
  json?: boolean;
  /** What a value must be, checked by the admin's forms and the headless variables alike. */
  check?: z.ZodType;
}

/** The variable that sets a limit on a headless server: `EMBASSY_LIMIT_` and its name in capitals. */
export function limitVariable(name: LimitName): string {
  return `EMBASSY_LIMIT_${name.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
}

/** A provider's client ID: no spaces, at most 255 characters. */
const CLIENT_ID = z.string().regex(/^\S{1,255}$/);
/** An Apple team or key ID. */
const APPLE_ID = z.string().regex(/^[A-Z0-9]{10}$/);

/** A scope token (RFC 6749, section 3.3). */
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,64}$/;

/**
 * Every setting, once (D98): the table the row's sealing, the headless
 * variables, comparing two settings and the admin's checks all read. In the
 * order the headless variables are listed.
 */
export const SETTING_FIELDS: readonly SettingField[] = [
  { path: 'publicUrl', env: 'EMBASSY_PUBLIC_URL', check: publicUrl },
  { path: 'serverName', env: 'EMBASSY_SERVER_NAME', check: z.string().min(1).max(80) },
  { path: 'contact', env: 'EMBASSY_CONTACT', check: z.email() },
  { path: 'privacyUrl', env: 'EMBASSY_PRIVACY_URL', check: z.url({ protocol: /^https$/ }) },
  { path: 'termsUrl', env: 'EMBASSY_TERMS_URL', check: z.url({ protocol: /^https$/ }) },
  { path: 'signInLinks', env: 'EMBASSY_SIGN_IN_LINKS' },
  { path: 'emailCodes', env: 'EMBASSY_SIGN_IN_CODES' },
  { path: 'passwordSignIn', env: 'EMBASSY_PASSWORD_SIGN_IN' },
  { path: 'emailSignUp' },
  { path: 'oidc.issuer', env: 'EMBASSY_OIDC_ISSUER' },
  { path: 'oidc.clientId', env: 'EMBASSY_OIDC_CLIENT_ID' },
  { path: 'oidc.clientSecret', env: 'EMBASSY_OIDC_CLIENT_SECRET', secret: 'oidc' },
  { path: 'oidc.label', env: 'EMBASSY_OIDC_LABEL', check: z.string().min(1).max(40) },
  {
    path: 'oidc.scopes',
    env: 'EMBASSY_OIDC_SCOPES',
    check: z.array(z.string().regex(SCOPE)).max(20),
  },
  { path: 'oidc.signUp' },
  // Sign-in with Google and with Apple (D190).
  { path: 'social.google.clientId', env: 'EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID', check: CLIENT_ID },
  {
    path: 'social.google.clientSecret',
    env: 'EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET',
    secret: 'social-google',
  },
  { path: 'social.google.signUp' },
  { path: 'social.apple.clientId', env: 'EMBASSY_SIGN_IN_APPLE_CLIENT_ID', check: CLIENT_ID },
  { path: 'social.apple.teamId', env: 'EMBASSY_SIGN_IN_APPLE_TEAM_ID', check: APPLE_ID },
  { path: 'social.apple.keyId', env: 'EMBASSY_SIGN_IN_APPLE_KEY_ID', check: APPLE_ID },
  {
    path: 'social.apple.privateKey',
    env: 'EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY',
    secret: 'social-apple',
  },
  { path: 'social.apple.signUp' },
  { path: 'social.apple.appIds', env: 'EMBASSY_SIGN_IN_APPLE_APP_IDS' },
  // Each connector's settings and variables come from its plugin (`connectors`, D109).
  { path: 'mail.provider' },
  { path: 'mail.settings', secret: 'mail', json: true },
  { path: 'mail.settings.apiKey', env: 'EMBASSY_RESEND_API_KEY' },
  { path: 'mail.settings.from', env: 'EMBASSY_MAIL_FROM' },
  { path: 'servicesOff', env: 'EMBASSY_SERVICES_OFF' },
  {
    path: 'writeReviewMinutes',
    env: 'EMBASSY_WRITE_REVIEW_MINUTES',
    check: z.int().min(WRITE_REVIEW_MINUTES.min).max(WRITE_REVIEW_MINUTES.max),
  },
  {
    path: 'customConnectors',
    env: 'EMBASSY_CUSTOM_CONNECTORS',
    check: z.enum(CUSTOM_CONNECTORS),
  },
  {
    path: 'customReviewers',
    env: 'EMBASSY_CUSTOM_CONNECTOR_REVIEWERS',
    check: z.array(z.email()).max(20),
  },
  { path: 'federation.name', env: 'EMBASSY_CENTRAL_NAME', check: z.string().refine(validName) },
  {
    path: 'federation.apiKey',
    env: 'EMBASSY_CENTRAL_API_KEY',
    secret: 'central-api-key',
    check: z.string().max(200).regex(/^\S*$/),
  },
  { path: 'assistants.registration', env: 'EMBASSY_ASSISTANT_REGISTRATION' },
  {
    path: 'assistants.trusted',
    env: 'EMBASSY_TRUSTED_ASSISTANTS',
    check: z.array(z.string().regex(ASSISTANT_HOST)).max(50),
  },
  { path: 'assistants.trustedOnly', env: 'EMBASSY_TRUSTED_ASSISTANTS_ONLY' },
  { path: 'agentQuestions', env: 'EMBASSY_AGENT_QUESTIONS' },
  { path: 'autoApproval', env: 'EMBASSY_AUTO_APPROVAL' },
  {
    path: 'agentClientIds',
    env: 'EMBASSY_AGENT_CLIENT_IDS',
    // Printable characters without spaces or commas, which separate them in the variable.
    check: z.array(z.string().regex(/^[\x21-\x2b\x2d-\x7e]{1,255}$/)).max(AGENT_CLIENT_IDS_MAX),
  },
  // `limits.toolCallsPerMinute` as `EMBASSY_LIMIT_TOOL_CALLS_PER_MINUTE`, and so on (D136).
  ...LIMIT_NAMES.map((name) => ({
    path: `limits.${name}`,
    env: limitVariable(name),
    check: limit,
  })),
  { path: 'federation.signingKey', secret: 'federation' },
  { path: 'federation.acceptsExternal', env: 'EMBASSY_CENTRAL_PUBLIC' },
  {
    path: 'federation.signupApproval',
    env: 'EMBASSY_SIGNUP_APPROVAL',
    check: z.enum(['auto', 'manual']),
  },
];

const FIELD_BY_PATH = new Map(SETTING_FIELDS.map((field) => [field.path, field]));

/** Whether `value` is one `path` may hold, by the table's check; true when it has none. */
export function validSetting(path: string, value: unknown): boolean {
  const check = FIELD_BY_PATH.get(path)?.check;
  return !check || check.safeParse(value).success;
}

type Tree = Record<string, unknown>;

function at(tree: unknown, path: string): unknown {
  let node = tree;
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Tree)[key];
  }
  return node;
}

/** Replaces each secret the table names in `tree` (a copy), parents before children. */
async function eachSecret(
  tree: Tree,
  change: (value: unknown, field: SettingField) => Promise<unknown>,
): Promise<void> {
  for (const field of SETTING_FIELDS) {
    if (!field.secret) continue;
    const keys = field.path.split('.');
    const last = keys.pop()!;
    const parent = keys.length ? at(tree, keys.join('.')) : tree;
    if (!parent || typeof parent !== 'object' || (parent as Tree)[last] === undefined) continue;
    (parent as Tree)[last] = await change((parent as Tree)[last], field);
  }
}

const context = (field: SettingField) => `settings/${field.secret}`;

/** Where a connector's secret field is sealed: bound to the connector and the field. */
const connectorContext = (connector: string, field: string) =>
  `settings/connectors/${connector}/${field}`;

/**
 * The connectors' entries with their secrets opened, for the plugins the
 * server has; without `connectors.google`, a row's `google` (as the release
 * before connector plugins wrote it) is Google's entry.
 */
async function openConnectors(
  row: Stored,
  vault: Vault,
  plugins: ConnectorPlugins,
): Promise<Record<string, ConnectorSettings>> {
  const out: Record<string, ConnectorSettings> = {};
  for (const [id, entry] of Object.entries(row.connectors ?? {})) {
    if (!plugins.get(id)) continue;
    const settings: Record<string, unknown> = {};
    const secrets = new Set(
      plugins
        .fields(id)
        .filter((f) => f.secret)
        .map((f) => f.name),
    );
    for (const [name, value] of Object.entries(entry.settings))
      settings[name] = secrets.has(name)
        ? (JSON.parse(await vault.open(value as string, connectorContext(id, name))) as unknown)
        : value;
    out[id] = { settings, project: entry.project ?? null };
  }
  const legacy = row.google;
  if (legacy && !out.google && plugins.get('google'))
    out.google = {
      settings: {
        clientId: legacy.clientId,
        clientSecret: await vault.open(legacy.clientSecret, 'settings/google'),
        ...(legacy.authorizeUrl ? { authorizeUrl: legacy.authorizeUrl } : {}),
      },
      project: legacy.project ?? null,
    };
  return out;
}

/** The connectors' entries for the row, each `secret()` field sealed on its own. */
async function sealConnectors(
  connectors: Record<string, ConnectorSettings>,
  vault: Vault,
  plugins: ConnectorPlugins,
): Promise<Record<string, z.infer<typeof storedConnector>>> {
  const out: Record<string, z.infer<typeof storedConnector>> = {};
  for (const [id, entry] of Object.entries(connectors)) {
    if (!plugins.get(id)) throw new Error(`the server has no connector ${id}`);
    const secrets = new Set(
      plugins
        .fields(id)
        .filter((f) => f.secret)
        .map((f) => f.name),
    );
    const settings: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(entry.settings)) {
      if (value === undefined) continue;
      settings[name] = secrets.has(name)
        ? await vault.seal(JSON.stringify(value), connectorContext(id, name))
        : value;
    }
    out[id] = { settings, ...(entry.project ? { project: entry.project } : {}) };
  }
  return out;
}

/**
 * Google's entry in the shape the release before connector plugins reads
 * (D110): its client, the secret sealed as `settings/google`, the project and
 * the consent page.
 */
async function legacyGoogleOf(
  connectors: Record<string, ConnectorSettings>,
  vault: Vault,
  plugins: ConnectorPlugins,
): Promise<z.infer<typeof legacyGoogle> | undefined> {
  const entry = connectors.google;
  if (!entry || !plugins.get('google')) return undefined;
  const { clientId, clientSecret, authorizeUrl } = entry.settings;
  if (typeof clientId !== 'string' || typeof clientSecret !== 'string') return undefined;
  return {
    clientId,
    clientSecret: await vault.seal(clientSecret, 'settings/google'),
    ...(entry.project ? { project: entry.project } : {}),
    ...(typeof authorizeUrl === 'string' ? { authorizeUrl } : {}),
  };
}

/**
 * What a row holds for connectors this server has no plugin for, kept as it
 * is (sealed) so that taking a plugin out of a deployment loses nothing.
 */
function foreignConnectors(
  raw: string | null,
  plugins: ConnectorPlugins,
): Pick<Stored, 'google' | 'connectors'> {
  if (raw === null) return {};
  const row = stored.safeParse(JSON.parse(raw));
  if (!row.success) return {};
  const connectors = Object.fromEntries(
    Object.entries(row.data.connectors ?? {}).filter(([id]) => !plugins.get(id)),
  );
  return {
    ...(row.data.google && !plugins.get('google') ? { google: row.data.google } : {}),
    ...(Object.keys(connectors).length ? { connectors } : {}),
  };
}

async function open(
  value: Stored,
  vault: Vault,
  plugins: ConnectorPlugins,
): Promise<ServerSettings> {
  const plain = structuredClone(value) as Tree;
  await eachSecret(plain, async (sealed, field) => {
    const text = await vault.open(sealed as string, context(field));
    return field.json ? (JSON.parse(text) as unknown) : text;
  });
  const row = plain as Stored & { mail?: { provider: string; settings: Record<string, unknown> } };
  return {
    publicUrl: row.publicUrl,
    serverName: row.serverName,
    connectors: await openConnectors(value, vault, plugins),
    mail: row.mail ? { provider: row.mail.provider, settings: row.mail.settings } : null,
    oidc: row.oidc ? { ...row.oidc } : null,
    social: {
      google: row.social?.google ? { ...row.social.google } : null,
      apple: row.social?.apple ? { ...row.social.apple } : null,
    },
    // Passwords are off only while a provider is there to sign in with.
    passwordSignIn: !(row.passwordSignIn === false && hasProvider(row)),
    federation: row.federation
      ? {
          name: row.federation.name,
          signingKey: row.federation.signingKey,
          apiKey: row.federation.apiKey ? row.federation.apiKey : null,
          acceptsExternal: row.federation.acceptsExternal ?? false,
          signupApproval: row.federation.signupApproval ?? 'auto',
        }
      : null,
    contact: row.contact ?? null,
    privacyUrl: row.privacyUrl ?? null,
    termsUrl: row.termsUrl ?? null,
    servicesOff: row.servicesOff ?? [],
    signInLinks: row.signInLinks ?? false,
    emailCodes: row.emailCodes ?? false,
    emailSignUp: row.emailSignUp ?? 'invite',
    writeReviewMinutes: row.writeReviewMinutes ?? WRITE_REVIEW_MINUTES.default,
    customConnectors: row.customConnectors ?? 'off',
    customRevision: row.customRevision ?? null,
    customReviewers: row.customReviewers ?? [],
    assistants: {
      registration: row.assistants?.registration ?? false,
      trusted: row.assistants?.trusted ?? [...DEFAULT_TRUSTED_ASSISTANTS],
      trustedOnly: row.assistants?.trustedOnly ?? false,
    },
    limits: { ...DEFAULT_LIMITS, ...row.limits },
    agentQuestions: row.agentQuestions ?? false,
    autoApproval: row.autoApproval ?? false,
    agentClientIds: row.agentClientIds ?? [],
  };
}

/** Whether settings name a provider to sign in with, so passwords can be off. */
export function hasProvider(value: {
  oidc?: unknown;
  social?: { google?: unknown; apple?: unknown } | undefined;
}): boolean {
  return Boolean(value.oidc || value.social?.google || value.social?.apple);
}

/** The row's `limits`, holding only those that differ from the default. */
function storedLimits(value: LimitSettings): Stored['limits'] {
  const changed = LIMIT_NAMES.filter((name) => value[name] !== DEFAULT_LIMITS[name]);
  return changed.length
    ? Object.fromEntries(changed.map((name) => [name, value[name]]))
    : undefined;
}

/** The row's `assistants`, holding only what differs from the default. */
function storedAssistants(value: ServerSettings['assistants']): Stored['assistants'] {
  const defaults =
    [...value.trusted].sort().join() === [...DEFAULT_TRUSTED_ASSISTANTS].sort().join();
  const row = {
    ...(value.registration ? { registration: true as const } : {}),
    ...(defaults ? {} : { trusted: [...value.trusted] }),
    ...(value.trustedOnly ? { trustedOnly: true as const } : {}),
  };
  return Object.keys(row).length ? row : undefined;
}

async function seal(
  value: ServerSettings,
  vault: Vault,
  plugins: ConnectorPlugins,
  foreign: Pick<Stored, 'google' | 'connectors'> = {},
): Promise<Stored> {
  const connectors = {
    ...foreign.connectors,
    ...(await sealConnectors(value.connectors, vault, plugins)),
  };
  const google = (await legacyGoogleOf(value.connectors, vault, plugins)) ?? foreign.google;
  const assistants = storedAssistants(value.assistants);
  const limits = storedLimits(value.limits);
  const row: Tree = {
    version: 1,
    publicUrl: value.publicUrl,
    serverName: value.serverName,
    ...(google ? { google } : {}),
    ...(Object.keys(connectors).length ? { connectors } : {}),
    ...(value.mail
      ? { mail: { provider: value.mail.provider, settings: structuredClone(value.mail.settings) } }
      : {}),
    ...(value.oidc ? { oidc: { ...value.oidc } } : {}),
    ...(value.social.google || value.social.apple
      ? {
          social: {
            ...(value.social.google ? { google: { ...value.social.google } } : {}),
            ...(value.social.apple ? { apple: { ...value.social.apple } } : {}),
          },
        }
      : {}),
    ...(value.passwordSignIn === false && hasProvider(value)
      ? { passwordSignIn: false as const }
      : {}),
    ...(value.federation
      ? {
          federation: {
            name: value.federation.name,
            signingKey: value.federation.signingKey,
            ...(value.federation.apiKey ? { apiKey: value.federation.apiKey } : {}),
            ...(value.federation.acceptsExternal ? { acceptsExternal: true } : {}),
            ...(value.federation.signupApproval === 'manual'
              ? { signupApproval: 'manual' as const }
              : {}),
          },
        }
      : {}),
    ...(value.contact ? { contact: value.contact } : {}),
    ...(value.privacyUrl ? { privacyUrl: value.privacyUrl } : {}),
    ...(value.termsUrl ? { termsUrl: value.termsUrl } : {}),
    ...(value.servicesOff.length ? { servicesOff: value.servicesOff } : {}),
    ...(value.signInLinks ? { signInLinks: true } : {}),
    ...(value.emailCodes ? { emailCodes: true as const } : {}),
    ...(value.emailSignUp === 'open' ? { emailSignUp: 'open' as const } : {}),
    ...(value.writeReviewMinutes !== WRITE_REVIEW_MINUTES.default
      ? { writeReviewMinutes: value.writeReviewMinutes }
      : {}),
    ...(value.customConnectors !== 'off' ? { customConnectors: value.customConnectors } : {}),
    ...(value.customRevision ? { customRevision: value.customRevision } : {}),
    ...(value.customReviewers.length ? { customReviewers: value.customReviewers } : {}),
    ...(assistants ? { assistants } : {}),
    ...(limits ? { limits } : {}),
    ...(value.agentQuestions ? { agentQuestions: true as const } : {}),
    ...(value.autoApproval ? { autoApproval: true as const } : {}),
    ...(value.agentClientIds.length ? { agentClientIds: value.agentClientIds } : {}),
  };
  await eachSecret(row, (plain, field) =>
    vault.seal(field.json ? JSON.stringify(plain) : (plain as string), context(field)),
  );
  return row as Stored;
}

/** Whether two settings say the same in every field of the table, whatever order their keys are in. */
export function sameSettings(a: ServerSettings, b: ServerSettings): boolean {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([x], [y]) => (x < y ? -1 : 1))
              .map(([k, v]) => [k, canonical(v)]),
          )
        : value;
  const leaves = SETTING_FIELDS.map((field) => field.path).concat([
    'connectors',
    'mail',
    'oidc',
    'social',
    'federation',
  ]);
  return leaves.every(
    (path) => JSON.stringify(canonical(at(a, path))) === JSON.stringify(canonical(at(b, path))),
  );
}

export class SettingsConflict extends Error {
  constructor() {
    super('The settings changed while you were editing them. Reload the page and try again.');
    this.name = 'SettingsConflict';
  }
}

/** The settings row and what it holds; `raw` tells the server whether to rebuild. */
export interface LoadedSettings {
  raw: string;
  settings: ServerSettings;
}

export class Settings {
  private readonly store: SettingsStore;
  private readonly vault: Vault;
  private readonly cache: Cache | undefined;
  private readonly log: Log;
  private readonly plugins: ConnectorPlugins;

  constructor(
    store: SettingsStore,
    vault: Vault,
    cache?: Cache,
    log: Log = consoleLog,
    plugins: ConnectorPlugins = new ConnectorPlugins(defaultConnectors()),
  ) {
    this.store = store;
    this.vault = vault;
    this.cache = cache;
    this.log = log;
    this.plugins = plugins;
  }

  /**
   * The row as stored, or null before setup. One read; cheap enough for every
   * request, and none while a shared cache holds it.
   */
  async raw(): Promise<string | null> {
    const cached = await this.cache?.get(CACHE_KEY).catch(() => null);
    if (cached) return cached;
    const raw = await this.store.get(SETTINGS_KEY);
    if (raw !== null) await this.cache?.set(CACHE_KEY, raw, CACHE_SECONDS).catch(() => {});
    return raw;
  }

  async open(raw: string): Promise<ServerSettings> {
    return open(stored.parse(JSON.parse(raw)), this.vault, this.plugins);
  }

  /** The first settings, written by the setup page; false when setup already saved some. */
  async create(settings: ServerSettings): Promise<boolean> {
    const created = await this.store.create(
      SETTINGS_KEY,
      JSON.stringify(await seal(settings, this.vault, this.plugins)),
    );
    await this.forget();
    return created;
  }

  /**
   * Applies `change` to the settings in `loaded` and stores the result, unless
   * someone changed them since `loaded` was read.
   */
  async update(
    loaded: LoadedSettings,
    change: (current: ServerSettings) => ServerSettings | Promise<ServerSettings>,
  ): Promise<void> {
    const next = JSON.stringify(
      await seal(
        await change(loaded.settings),
        this.vault,
        this.plugins,
        foreignConnectors(loaded.raw, this.plugins),
      ),
    );
    const swapped = await this.store.swap(SETTINGS_KEY, loaded.raw, next);
    await this.forget();
    if (!swapped) throw new SettingsConflict();
  }

  /** Drops the cached row, so the next read sees the database's; at worst it lapses in a minute. */
  private async forget(): Promise<void> {
    await this.cache?.delete(CACHE_KEY).catch((error: unknown) => {
      this.log.error('cache.delete_failed', { message: messageOf(error) });
    });
  }
}

/** Settings for a server set up at `publicUrl`, before the admin changed anything. */
export function initialSettings(url: string): ServerSettings {
  return {
    publicUrl: url,
    serverName: new URL(url).host,
    connectors: {},
    mail: null,
    oidc: null,
    social: { google: null, apple: null },
    passwordSignIn: true,
    federation: null,
    contact: null,
    privacyUrl: null,
    termsUrl: null,
    servicesOff: [],
    signInLinks: false,
    emailCodes: false,
    emailSignUp: 'invite',
    writeReviewMinutes: WRITE_REVIEW_MINUTES.default,
    customConnectors: 'off',
    customRevision: null,
    customReviewers: [],
    assistants: {
      registration: false,
      trusted: [...DEFAULT_TRUSTED_ASSISTANTS],
      trustedOnly: false,
    },
    limits: { ...DEFAULT_LIMITS },
    agentQuestions: false,
    autoApproval: false,
    agentClientIds: [],
  };
}

/** A federation entry for `name`, with a new signing key. */
export async function newFederation(name: string): Promise<
  | {
      name: string;
      signingKey: string;
      apiKey: null;
      acceptsExternal: false;
      signupApproval: 'auto';
    }
  | string
> {
  const clean = name.trim().toLowerCase();
  if (!validName(clean))
    return 'Use 2 to 31 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen.';
  return {
    name: clean,
    signingKey: await generatePrivateText(),
    apiKey: null,
    acceptsExternal: false,
    signupApproval: 'auto',
  };
}

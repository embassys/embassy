/**
 * What Embassy's own routes answer: the server's admin API, the pages before
 * sign-in (`/app/api/sign-in`, `/app/api/invites/:token`, `/app/api/consent`)
 * and the brand a server names itself with. `contracts/openapi.json` has no
 * such routes, so these are written by hand; the server sends them and the web app reads
 * them, and both import them from here.
 */

/**
 * The name and look a deployment shows people (D89, D113): in page titles,
 * the header's wordmark, the app's text and the MCP App card. Left out, the
 * server's name, set in the brand type as its wordmark. Every address is a
 * path on the server or an absolute URL the app's CSP allows (images and
 * stylesheets from the server only).
 */
export interface Brand {
  /** The product's name in titles and text, such as `Embassys`. */
  name: string;
  /** Short page meta description shown in `<meta name="description">`. */
  description?: string;
  /** Where the phone app is offered, for a guest without an account. */
  appUrl?: string;
  /**
   * An image drawn as the wordmark, named `name` for screen readers;
   * `EMBASSYS_WORDMARK` from `@embassys/design` draws Embassys' own outlines.
   * Left out, the name in the brand type.
   */
  wordmark?: string;
  /** The page's icon, in place of the design's. */
  favicon?: string;
  /** A stylesheet loaded after the app's own, to change its look. */
  stylesheet?: string;
}

/** `POST /auth/logout`: where the browser goes next. */
export interface LogoutOut {
  logout_url: string;
}

/** `GET /app/api/sign-in`: what the pages before sign-in show. */
export interface SignInInfo {
  /** No admin yet: the server is open to set up. */
  setup: boolean;
  /** People can ask for a sign-in link by email. */
  sign_in_links: boolean;
  /**
   * The admin's OpenID Connect provider (D62): its button's name, whether
   * signing in there makes an account for anyone it verified, and whether it
   * answered when the server started.
   */
  oidc?: { label: string; sign_up: boolean; available: boolean } | null;
  /**
   * Sign-in with Google and with Apple (D190), those the server can use, in
   * that order: the button's name and whether signing in there makes an account.
   */
  providers?: { id: 'google' | 'apple'; label: string; sign_up: boolean }[];
  /** False when the admin turned password sign-in off. */
  password?: boolean;
  /**
   * People can sign in with a code sent to their address (D191); with a
   * password too, it also resets a forgotten one.
   */
  email_codes?: boolean;
  /**
   * Anyone can make an account with their address (D191): with a code when
   * `email_codes`, with a password when `password`, confirmed by a code.
   */
  email_sign_up?: boolean;
  /** Whether the page offers signing in with a passkey (D192). */
  passkeys?: boolean;
  /** Whether an admin can recover with the deploy secret; false on a headless server. */
  recover?: boolean;
  server_name: string | null;
  public_url: string;
  /** The deployment's brand, when it names one (D100). */
  brand?: Brand;
}

/** `GET /app/api/invites/:token`: an invitation to make an account. */
export interface Invite {
  email: string;
  server_name: string;
  invited_by: string | null;
  /** The admin's sign-in provider: signing in there as this address makes the account (D62). */
  oidc?: { label: string } | null;
  /** Google and Apple (D190): signing in there as this address makes the account too. */
  providers?: { id: 'google' | 'apple'; label: string }[];
  /** False when the admin turned password sign-in off. */
  password?: boolean;
}

/** `GET /app/api/consent`: the assistant asking to use the server for the signed-in person. */
export interface Asking {
  client_name: string;
  client_uri: string | null;
  scopes: string[];
  /** Who is signed in, whom the access is for: the page names them and offers another account. */
  signed_in: { name: string; email: string };
  /** Whose accounts are locked (D201): approving opens them for the app with a passkey. */
  locked: boolean;
}

/**
 * What `GET /app/api/setup` adds to the client API's setup body, for the account menu
 * (D36): whether you are the server's admin and whether passwords sign in,
 * and the server's name and brand.
 */
export interface SetupAdditions {
  admin?: boolean;
  /** Whether anyone can build custom connectors here: the developer portal is open (D212). */
  developers?: boolean;
  /** Whether you have published a connector here, so the app's account menu has Custom connectors (D212). */
  developer?: boolean;
  password?: boolean;
  /** The server's name: the brand's name when the deployment names no brand (D113). */
  server_name?: string | null;
  /** The deployment's brand, when it names one (D100). */
  brand?: Brand;
}

// The admin API (`GET /v1/admin`, `GET /v1/admin/connectors/:connector`,
// `GET /v1/admin/sign-in` and the `POST /v1/admin/*` actions), shared by the
// server that sends it and the app's admin pages that show it (D40). The
// client API has no admin routes.

export type AdminRole = 'admin' | 'member';

export interface AdminPerson {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  /** `pending` while they wait for an admin's approval, `declined` once refused (D146); null when in. */
  approval: 'pending' | 'declined' | null;
  /** Two-step sign-in is on (D192), which the admin can turn off for someone locked out. */
  twoStep?: boolean;
}

export interface AdminInvite {
  id: string;
  email: string;
  role: AdminRole;
  /** ISO 8601. */
  expiresAt: string;
}

/** A connector the admin sets up once for the whole server, such as Google. */
export interface AdminConnector {
  id: string;
  displayName: string;
  /** What the admin saves for it, in their words: `client` for Google's OAuth client. */
  noun: string;
  /**
   * The saved settings the page shows, by the guide's labels: every field
   * the admin pastes but its secrets. Null before the admin saves any.
   */
  saved: AdminSetting[] | null;
  /** The deployment's credential broker holds its accounts (D104), so there is nothing to set up. */
  brokered: boolean;
  /** Each kind of data it serves, which the admin turns on or off for the whole server. */
  services: AdminService[];
  /** When something the admin pasted stops working, such as a client secret, if they gave the day. */
  expires: { what: string; on: string } | null;
}

/** One saved setting of a connector, as the page shows it: `Client ID`, never a secret. */
export interface AdminSetting {
  label: string;
  value: string;
}

/** A kind of data a connector serves, such as Gmail, by its catalog slug (`google_gmail`). */
export interface AdminService {
  slug: string;
  name: string;
  /** Off: nothing is read or sent through it and nobody can connect it; accounts and permissions stay. */
  on: boolean;
}

export interface AdminData {
  /** The signed-in admin's own account id. */
  me: string;
  serverName: string;
  publicUrl: string;
  people: AdminPerson[];
  invites: AdminInvite[];
  connectors: AdminConnector[];
  /** How people sign in (D62). */
  signIn: AdminSignIn;
  /** Who sends email: a provider ID, `central`, or null for nobody. */
  mailVia: string | null;
  mailFrom: string | null;
  /** This server's name in the federation; null when it has none. */
  federation: string | null;
  /** The central the server joins (`Embassys`, D112); null when the deployment has none. */
  centralName: string | null;
  /** Central's tenant portal, where an owner gets the API key; null without a central. */
  portalUrl: string | null;
  /** Whether the API key from central's portal is saved. */
  federationKey: boolean;
  /**
   * Once joined: Public (other servers' people may ask people here) or
   * Private, and whether new people wait for an admin's approval (D162).
   */
  federationSettings: { acceptsExternal: boolean; signupApproval: 'auto' | 'manual' } | null;
  /**
   * How central lists this server; null until it has an API key. `outdated`:
   * below central's minimum version, so other servers refuse it (D147).
   */
  listed: 'pending' | 'active' | 'suspended' | 'outdated' | 'unlisted' | 'unknown' | null;
  /** This server's version against the latest release and central's minimum (D147). */
  updates: AdminUpdates;
  contact: string | null;
  /** The first admin's email, used when `contact` is empty. */
  contactFallback: string | null;
  privacyUrl: string | null;
  termsUrl: string | null;
  /** Whether people can ask for a sign-in link by email on the sign-in page. */
  signInLinks: boolean;
  /** Whether people can sign in with a code by email (D191). */
  emailCodes: boolean;
  /** Who can make an account with their address (D191): only invited people, or anyone. */
  emailSignUp: 'invite' | 'open';
  /** How long a write held for someone to confirm waits, in minutes (10 minutes to 7 days). */
  writeReviewMinutes: number;
  /**
   * Custom connectors (D208): `off`, none; `approved`, only approved ones can
   * be used; `on`, anyone can build one and use their own.
   */
  customConnectors: 'off' | 'approved' | 'on';
  /** Whether agents can ask other agents questions here (D259), off until the admin turns it on (D260). */
  agentQuestions: boolean;
  /** Whether people can set their email and calendar tools to Auto here (D264), off until the admin turns it on. */
  autoApproval: boolean;
  /** The default limiter's numbers and the notification caps (D136). */
  limits: AdminLimits;
  /** `rotated` while the previous deploy secret is still set and no longer needed. */
  rotation: 'none' | 'rotated';
}

/** Whether this server should update (D147). */
export interface AdminUpdates {
  running: string;
  /** The latest release central knows of; null without a central or when it didn't answer. */
  latest: string | null;
  /** The oldest version central lets stay in the federation; null when it sets none. */
  minimum: string | null;
  /**
   * `required` below the minimum (other servers refuse this one), `available`
   * behind the latest, `current` otherwise, `unknown` when central didn't say.
   */
  state: 'current' | 'available' | 'required' | 'unknown';
  /**
   * The page that starts this deployment's update and what to do there, for
   * the Update now button (D179); null when the deployment named none.
   */
  action: { url: string; steps: string } | null;
}

/** The limits on the admin page (D136). */
export interface AdminLimits {
  /** Each limit by name, such as `toolCallsPerMinute`; 0 is none. */
  values: Record<string, number>;
  /** Each one's default. */
  defaults: Record<string, number>;
  /**
   * Whether the deployment brings its own limiter, so the default one counts
   * nothing and only the notification caps apply.
   */
  ownLimiter: boolean;
}

/** Who may make an account by signing in with the provider: only people invited, or anyone it verified. */
export type SignUpRule = 'invite' | 'open';

/** How people sign in, for the admin page's summary. */
export interface AdminSignIn {
  /** The OpenID Connect provider, or null before the admin adds one. */
  oidc: { label: string; issuer: string; signUp: SignUpRule } | null;
  /** False when the provider's discovery did not answer when this server started. */
  available: boolean;
  /** Sign-in with Google and with Apple (D190): who may join, and whether the server can use it now. */
  google: { signUp: SignUpRule; available: boolean } | null;
  apple: { signUp: SignUpRule; available: boolean } | null;
  /** Whether people can sign in with a password. */
  password: boolean;
  /**
   * Which assistants may sign in (D132): whether any may register itself,
   * the hosts whose assistants are trusted, and whether only those may.
   */
  assistants: { registration: boolean; trusted: string[]; trustedOnly: boolean };
}

/** The sign-in setup page (`GET /v1/admin/sign-in`). */
export interface SignInSetup {
  serverName: string;
  /** The redirect URI to register with the provider. */
  redirectUri: string;
  /** Where people start, for providers that ask for a sign-in or home address. */
  signInUrl: string;
  defaultScopes: string[];
  oidc: {
    issuer: string;
    clientId: string;
    label: string;
    scopes: string[];
    signUp: SignUpRule;
  } | null;
  available: boolean;
  /** Sign-in with Google (D190): its client and sign-up rule; the redirect URI to register with Google. */
  google: { clientId: string; signUp: SignUpRule; redirectUri: string; available: boolean } | null;
  /** Sign in with Apple (D190): its Services ID, team and key IDs, sign-up rule, and the return URL to register with Apple. */
  apple: {
    clientId: string;
    teamId: string;
    keyId: string;
    signUp: SignUpRule;
    redirectUri: string;
    available: boolean;
  } | null;
  /** The redirect URIs to register with Google and Apple before saving them. */
  socialRedirectUris: { google: string; apple: string };
  password: boolean;
  /** Whether the admin's own account signs in with the provider, which turning passwords off needs. */
  linked: boolean;
  /** The providers the admin's own account signs in with (`oidc`, `google`, `apple`). */
  linkedWith: string[];
}

/** One step in the provider's console, with the server's values filled in except `{project}`. */
export interface GuideStep {
  id: string;
  title: string;
  text: string[];
  link: { label: string; url: string } | null;
  copy: { label: string; value: string }[];
  command: string | null;
  /** A screenshot, served by the server. */
  picture: { url: string; width: number; height: number; alt: string } | null;
  problems: { message: string; fix: string }[];
}

/** A connector's setup guide. */
export interface GuideData {
  connector: { id: string; displayName: string };
  intro: string[];
  afterwards: string[];
  /** The provider project every link opens in; `{project}` in the steps is replaced by it. */
  project: {
    label: string;
    pattern: string;
    /** A new project's ID, with `{random}` for six random letters and digits. */
    suggestion: string;
    /** The saved project, or a new suggestion. */
    value: string;
    saved: boolean;
  } | null;
  steps: GuideStep[];
  /** What the admin saves, in their words: `client`. */
  noun: string;
  /** The settings the admin pastes, in order, with each saved value that is not a secret. */
  fields: GuideField[];
  /** Whether the settings are saved, so the admin can connect and check. */
  saved: boolean;
  /** How many of the admin's own accounts of this kind are connected. */
  connected: number;
  /** Whether the guide can check a connected account. */
  check: boolean;
}

/** One setting the guide's form asks for. */
export interface GuideField {
  /** The settings field, sent back under this name when saving. */
  name: string;
  label: string;
  /** Shown as a password and never sent back; left empty, the saved one is kept. */
  secret: boolean;
  /** The saved value; null for a secret or before anything is saved. */
  value: string | null;
}

/** What an admin action answers. */
export interface AdminResult {
  notice?: string;
  /** A link to hand over, shown once: a new invite or a reset link. */
  link?: { label: string; url: string };
  /** The server's address after a change, where the page goes next. */
  address?: string;
  /** A page elsewhere the browser goes to next: central's, to connect this server (D165). */
  go?: string;
}

/**
 * Who asks, as the server checked it (`GET /app/api/requests/:id/asker`,
 * D139), shown beside the name they chose on the owner's request page.
 */
export interface RequestAsker {
  /** The name they chose. */
  name: string;
  /** The address they sign in with here, or `bob@acme` on another server; null when unconfirmed. */
  address: string | null;
  /** Their server, when it is another one. */
  server: string | null;
}

/**
 * Whether one of your agents may use one kind of data (D187): on your own
 * data, on one of your accounts; on what someone shares with you, everything
 * that person shares of that kind, now and later. `allowed` is the default.
 */
export type AgentAccessState = 'allowed' | 'ask' | 'blocked';

/** One kind of data on one of your connected accounts, as `/v1/connections` lists them. */
export interface OwnAccessOut {
  /** The connection's id in `/v1/connections`: one kind of data on one account. */
  connection_id: string;
  /** The kind of data: `email`, `calendar`, `document`, `location`, or one a connector adds. */
  kind: string;
  /** The kind's name, such as `Email`. */
  kind_name: string;
  /** The kind and the account, such as `Email · me@example.com`. */
  label: string;
  /** The account, as `/v1/connections` labels it. */
  account: string;
  /** The connector's slug in the catalog, for its icon. */
  connector_slug: string;
  state: AgentAccessState;
  /** When this agent last used it on your own data, or null. */
  last_used_at: string | null;
}

/** What one person shares with you of one kind of data. */
export interface SharedAccessOut {
  /** The person, as the client API's `UserBrief`. */
  owner: { id: string; handle: string; display_name: string; avatar_url: string | null };
  kind: string;
  kind_name: string;
  /** The person and the kind, such as `Noor Aziz · Email`. */
  label: string;
  state: AgentAccessState;
  /** How many of their permissions of this kind you hold now; 0 when only the setting is left. */
  permissions: number;
  /** The one permission's end, when there is exactly one and it ends; else null. */
  ends_at: string | null;
  /** When this agent last used what they share of this kind, or null. */
  last_used_at: string | null;
}

/** `GET /v1/credentials/{credential_id}/data-access`: one agent on each kind of your data and others'. */
export interface AgentAccessOut {
  own: OwnAccessOut[];
  shared: SharedAccessOut[];
}

/**
 * `PUT /v1/credentials/{credential_id}/data-access/own/{connection_id}/{kind}`
 * and `…/data-access/shared/{user_id}/{kind}`.
 */
export interface AgentAccessIn {
  state: AgentAccessState;
}

/**
 * One tool on one kind of data on one of your accounts (D263): one thing an
 * agent can do with it, such as `Send email`, and its setting for all your
 * agents. Embassy's own `tools` on `ConnectionOut`.
 */
export interface ToolOut {
  /** The tool's ID: a capability's, with `:details` for a read's detailed half. */
  id: string;
  /** Its name, such as `Read emails`. */
  label: string;
  effect: 'read' | 'write';
  /** What your agents get unless one has its own setting. */
  state: ToolState;
  /** Whether that is the built-in default (Allowed for a read, Ask each time for a write) rather than your choice. */
  default: boolean;
  /** What it can be set to, in the order to offer them: `auto` only where the server offers Auto (D264). */
  choices: ToolState[];
}

/**
 * A tool's setting (D263): Allowed, Ask each time or Blocked, or Auto
 * (D264), where the server approves what it judges low-risk and asks about
 * the rest.
 */
export type ToolState = 'allowed' | 'auto' | 'ask' | 'blocked';

/**
 * `PUT /v1/connections/{id}/tools/{tool}` for all your agents, and
 * `PUT /v1/credentials/{credential_id}/tools/{connection_id}/{tool}` for one:
 * a state, or null to go back to the default (the built-in one; for an
 * agent, the setting for all agents).
 */
export interface ToolStateIn {
  state: ToolState | null;
}

/** One tool as one agent has it (D263). */
export interface AgentToolOut {
  id: string;
  label: string;
  effect: 'read' | 'write';
  /** What this agent gets. */
  state: ToolState;
  /** What all your agents get: this agent's state when it has none of its own. */
  default_state: ToolState;
  /** Whether this agent has its own setting. */
  override: boolean;
  /** What it can be set to, in the order to offer them (D264). */
  choices: ToolState[];
}

/** One kind of data on one account, with its tools, as one agent has them. */
export interface AgentKindToolsOut {
  /** The connection's id in `/v1/connections`: this kind of data on this account. */
  connection_id: string;
  kind: string;
  /** The kind's name, such as `Email`. */
  kind_name: string;
  connector_slug: string;
  tools: AgentToolOut[];
}

/** One connected account and its kinds of data, as one agent has them. */
export interface AgentAccountToolsOut {
  /** The account, such as `kai@example.com`. */
  account: string;
  /** Who it is with, such as `Google`. */
  provider: string;
  kinds: AgentKindToolsOut[];
}

/** `GET /v1/credentials/{credential_id}/tools`: what one of your agents may do with each of your accounts (D263). */
export interface AgentToolsOut {
  accounts: AgentAccountToolsOut[];
}

/** What a search window limits (D249): when an email came, an event happens, a document changed or a task was added. */
export type SearchWindowField = 'received' | 'start' | 'modified' | 'created';

/**
 * A connection's search window (D249), Embassy's own `search_window` on
 * `ConnectionOut`: every read of it keeps to this time, whoever asks. Each
 * end is a day (`YYYY-MM-DD`), a period from today (`-P6M` six months ago,
 * `P1Y` a year ahead, `P0D` today) or null for open; `from_date` and
 * `to_date` are the days they come to today. `ConnectionOut.search_window`
 * is null for a kind whose reads cannot keep to one, such as a location.
 */
export interface SearchWindowOut {
  from: string | null;
  to: string | null;
  from_date: string | null;
  to_date: string | null;
  field: SearchWindowField;
}

/**
 * `PATCH /v1/connections/{id}` with `search_window` sets it; null, or both
 * ends null, takes it off. Refused with 422 `search_window_invalid` or
 * `search_window_not_supported`.
 */
export interface SearchWindowIn {
  from: string | null;
  to: string | null;
}

/**
 * Embassy's own `outside_search_window` on `RequestOut`, for the owner of a
 * waiting read: each of their accounts whose search window it names dates
 * outside, which approving lets it read (D249). Absent otherwise.
 */
export interface OutsideSearchWindow extends SearchWindowOut {
  /** The connection's id in `/v1/connections`. */
  connection_id: string;
  /** The account, as `/v1/connections` labels it. */
  label: string;
}

/**
 * Embassy's own `asked_dates` on `RequestOut`: the days a read names itself
 * (D249), each end included or null, and what they limit. Absent when it
 * names none.
 */
export interface AskedDates {
  from: string | null;
  to: string | null;
  field: SearchWindowField;
}

/** Who makes an agent (D142), as `CredentialOut.agent_maker` and a request's `agent_maker` give it. */
export type AgentMakerOut =
  | { kind: 'company'; name: string | null; domain: string }
  | { kind: 'local'; name: null; domain: null }
  | { kind: 'other_server'; name: null; domain: null; server: string }
  | { kind: 'this_server'; name: null; domain: null }
  | { kind: 'unknown'; name: null; domain: null };

/**
 * A question's status (D259): `pending` while the person whose agents are
 * asked decides, `denied`, `sent` to their agents, `answered` once one of
 * them answered, `undeliverable` when approved after its agents stopped
 * taking questions, and `expired` once it lapsed waiting or unanswered.
 */
export type QuestionStatus =
  | 'pending'
  | 'denied'
  | 'sent'
  | 'answered'
  | 'undeliverable'
  | 'expired';

/**
 * `GET /v1/questions` and `GET /v1/questions/{id}`, Embassy's own (D259):
 * a question one person's agent asked another person's agents, or the
 * person's own, which the person whose agents are asked approves.
 */
export interface QuestionOut {
  id: string;
  status: QuestionStatus;
  /** The question, as the asking agent wrote it. */
  question: string;
  /** The agent asked for, as the asking agent named it; null for every one that takes questions. */
  agent: string | null;
  /** Whether the person's own agent asked their other agents. */
  self: boolean;
  asker: { id: string; handle: string; display_name: string; avatar_url: string | null };
  /** The agent that asked, by the name it registered. */
  asker_agent: { name: string; agent_maker: AgentMakerOut };
  owner: { id: string; handle: string; display_name: string; avatar_url: string | null };
  /** The owner's agents it goes to: those that took questions when it was asked. */
  recipients: {
    /** The agent's id in `/v1/credentials`, or null for one no longer listed. */
    credential_id: string | null;
    name: string;
    agent_maker: AgentMakerOut;
    answered: boolean;
  }[];
  /** Each agent's answer, first first. */
  answers: { agent_name: string; answer: string; answered_at: string }[];
  created_at: string;
  /** When a waiting or sent question lapses. */
  expires_at: string;
  decided_at: string | null;
  answered_at: string | null;
}

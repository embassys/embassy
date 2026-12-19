// Shapes of the JSON the app reads. Those in the client API's contract are checked
// against the types generated from it (`@embassys/contracts`) in contract.ts,
// so a field the contract drops or changes fails `tsc`; the rest are the
// server's own answers.
import type { Brand, ToolOut } from "@embassys/contracts";
import { servedBy, type Catalog } from "./catalog";

export interface UserBrief {
  id: string;
  handle: string;
  display_name: string;
  avatar_url?: string | null;
}

/** A person as listed by /v1/access and saved links. */
export interface Person {
  id: string;
  target: string;
  handle: string;
  display_name: string;
}

export interface Me {
  id: string;
  handle: string;
  handle_confirmed: boolean;
  email: string;
  display_name: string;
  avatar_url: string | null;
  /** `invited` for someone asked by email who has no account yet. */
  status?: string;
  /**
   * Answering through an invite email's link, without an account: the app
   * shows only what a guest can do, as the server allows a guest only those routes.
   */
  guest?: boolean;
}

/** The owner's own results for a pending read, from the service's preview. */
export interface RequestPreview {
  count: number | null;
  sample: Record<string, unknown>[];
  note: string;
  outcome?: "results" | "none" | "unavailable" | "action" | null;
}

export interface Template {
  id: string;
  slug: string;
  version: number;
  ref: string;
  name: string;
  description: string;
  param_schema: { properties?: Record<string, unknown>; required?: string[] };
  tool?: string | null;
  operation?: string | null;
  effect?: string;
  guardrails?: Record<string, string>;
  returned_fields: string[];
  narrowable_params: string[];
  max_validity_days: number;
}

/**
 * `ConnectorAvailability` in the contract: whether the product
 * offers a connector at all. Not a user's account health — that is
 * `ConnectorState` below, and the two share the word `disabled` (D38).
 */
export type ConnectorAvailability = "enabled" | "beta" | "disabled";

/** One connector the product offers (`ConnectorOut` plus its first template page). */
export interface Connector {
  id: string;
  slug: string;
  provider?: string;
  display_name: string;
  category: string;
  docs_url?: string | null;
  status: ConnectorAvailability;
  scope_sensitivity?: string;
  templates?: Template[];
  next_cursor?: string | null;
  field_labels?: Record<string, string>;
}

/** The connect flow a configured connector uses; the native flow was removed with its reads (D70). */
export type ConnectBackend = "composio" | "composio.sessions";

/** A client registered for agents that ask for a client ID (D265). */
export interface AgentClient {
  client_id: string;
  /** The client's name, such as the agent's; null when it has none. */
  name: string | null;
}

export interface Setup {
  connectors: (Connector & { backend: ConnectBackend })[];
  catalog: Connector[];
  /** The kinds, capabilities and connectors as the apps draw them (GET /v1/catalog). */
  definitions?: Catalog;
  callback_url: string;
  mcp_url: string | null;
  /** Embassy's addition (D36): whether you are the server's admin, for the account menu. */
  admin?: boolean;
  /** Embassy's addition, for admins only: whether the server sends email yet, for Home's finish-setup card. */
  email_set_up?: boolean;
  /** Embassy's addition: whether passwords sign in here, for the account menu's Change password. */
  /** Embassy's addition (D212): whether the developer portal is open. */
  developers?: boolean;
  /** Embassy's addition (D212): whether this person has published a connector, so the account menu has Custom connectors. */
  developer?: boolean;
  password?: boolean;
  /** Embassy's addition (D192): whether two-step sign-in is offered, for the account page. */
  second_step?: boolean;
  /** Embassy's addition (D192): whether passkeys are offered, for the account page. */
  passkeys?: boolean;
  /** Embassy's addition (D260): whether agents ask other agents questions here, so Home lists them. */
  questions?: boolean;
  /**
   * Embassy's addition (D265): the clients registered here for agents that ask
   * for a client ID, each with its client's name, for Connect an agent.
   */
  agent_clients?: AgentClient[];
  /** Embassy's addition (D113): the server's name, the brand's when the deployment names none. */
  server_name?: string | null;
  /** Embassy's addition (D89): the deployment's brand, when it names one. */
  brand?: Brand;
}

/**
 * `ConnectorStatus` in the contract — a linked account's health.
 *
 * Spelled out as a union rather than left as `string` so that the next time
 * these words change, `tsc` names every site instead of the app quietly
 * misreading live accounts. The last change went unnoticed here: the
 * connector/connection table merge renamed `active` to `connected`, since the
 * row holding the status is now the connector itself rather than a connection
 * to one, and folded `revoked_by_user` into plain `revoked` after
 * `revoked_by_provider` was deleted as a value the server never wrote. Six
 * files compared against the old words and none of them stopped compiling.
 *
 * Do not confuse these with a permission's status, which is a different enum
 * and still has `active` in it. That overlap is why `status === "active"` was
 * able to survive review on both sides of the rename.
 *
 * A server newer than this bundle can still send something not listed here,
 * which the union cannot prevent; the helpers below are therefore written so
 * an unrecognised word reads as "not connected and not revoked" — no badge,
 * no Reconnect, nothing destructive — rather than as any particular state.
 */
export type ConnectorState = "connected" | "needs_reauth" | "revoked" | "disabled";

export interface Connection {
  /** This account: what Disconnect acts on. */
  id: string;
  /** The connector *kind*, shared by every account of it — not this account (D39). */
  connector_id?: string;
  connector_slug: string;
  connector_display_name: string;
  external_account_label: string;
  /** The provider would not name the account, so the label is a stand-in (D41). */
  identity_unavailable?: boolean;
  /** Embassys paused this account's integration while a problem is fixed (D86). */
  integration_disabled?: boolean;
  cleanup_pending?: boolean;
  can_refresh_identity?: boolean;
  backend?: string | null;
  granted_scopes?: string[];
  status: ConnectorState;
  /** A location device connected from the app this request came from; always false on the web. */
  this_device?: boolean;
  visible_on_profile?: boolean;
  /**
   * When the owner's access through this account ends; null means no end
   * date. Not the provider token's expiry. Past it the account still reads
   * `connected` until a sweeper reaches it, but nothing is read through it.
   * Never shown: nothing sets it yet; it only keeps such an
   * account out of approvals and share links, as the server would refuse it.
   */
  expires_at?: string | null;
  last_used_at?: string | null;
  created_at: string;
  /**
   * Embassy's own (D249): the time its searches keep to, whoever asks; null
   * for a kind whose reads cannot keep to one (a location), missing from an
   * older server.
   */
  search_window?: SearchWindow | null;
  /**
   * Embassy's own (D263): each thing an agent can do with this kind of data
   * on this account, with what all your agents get; missing from an older
   * server.
   */
  tools?: ToolOut[];
}

/** What a time limit keeps to: when an email came, an event happens, a document changed or a task was added. */
export type SearchWindowField = "received" | "start" | "modified" | "created";

/**
 * A connector's time limit (D249): each end a day (`YYYY-MM-DD`), a period
 * from today (`-P6M` six months ago, `P1Y` a year ahead, `P0D` today) or null
 * for open, and the days they come to today.
 */
export interface SearchWindow {
  from: string | null;
  to: string | null;
  from_date: string | null;
  to_date: string | null;
  field: SearchWindowField;
}

/** Past the end date set on it, whatever its status still says. */
export const hasLapsed = (c: Connection) => !!c.expires_at && new Date(c.expires_at).getTime() <= Date.now();
/** Whether anything can still be read through this account. */
export const isConnected = (c: Connection) => c.status === "connected" && !hasLapsed(c);
/**
 * The connector backends an approval may bind to: the server refuses any
 * other with `connection_backend_mismatch`. Keep the two in step.
 */
export const APPROVABLE_BACKENDS: ReadonlySet<string> = new Set(["composio.sessions", "internal.profile", "internal.location", "internal.calendar"]);
/** The server's own backends, for an account listed without its binding. */
const OWN_BACKEND: Record<string, string> = { envoy_profile: "internal.profile", envoy_location: "internal.location", envoy_calendar: "internal.calendar" };
/** The account built into every Embassys account, the profile: nothing to connect or disconnect. */
export const isBuiltIn = (slug: string | null | undefined) => slug === "envoy_profile";
/**
 * A device that answers location requests, connected from the Embassys app on
 * it: one account per device, named by its owner, renamed or removed like any
 * account but never added from the web.
 */
export const isLocationDevice = (slug: string | null | undefined) => slug === "envoy_location";
/**
 * An iPhone's or iPad's own calendars, connected from the Apple app on it.
 * Like a location device, the web never connects one but approves with it.
 */
export const isDeviceCalendar = (slug: string | null | undefined) => slug === "envoy_calendar";
/**
 * The templates a device calendar serves, by id without version: reading
 * events and adding one (the service's `calendar.events` and
 * `calendar.create_event` operations). Busy times across calendars stay
 * Google's. `DeviceCalendars.templates` in the Apple app.
 */
const DEVICE_CALENDAR_TEMPLATES: ReadonlySet<string> = new Set(["calendar.read", "calendar.write", "calendar.events", "calendar.create_event"]);
/**
 * Whether an account can serve a request or permission for this connector and
 * template (`calendar.read@1`): its own connector's, or a device calendar for
 * the Google Calendar templates it implements (`bundle.serves` on the service).
 */
export const serves = (c: Connection, slug: string, templateRef: string) =>
  c.connector_slug === slug ||
  // The service's answer for this contract, in the catalog: an Outlook mailbox
  // serves the Gmail "email from", a device calendar the Google event reads.
  // The request's own connector serves the contract too, so a request is never
  // answered by an account of another kind.
  (!!servedBy(templateRef)?.includes(c.connector_slug) && !!servedBy(templateRef)?.includes(slug)) ||
  (isDeviceCalendar(c.connector_slug) && (slug === "google_calendar" || isDeviceCalendar(slug)) && DEVICE_CALENDAR_TEMPLATES.has(templateRef.split("@")[0] ?? ""));
/** Whether an approval can bind to this account. */
export const canApproveWith = (c: Connection) =>
  APPROVABLE_BACKENDS.has(c.backend ?? OWN_BACKEND[c.connector_slug] ?? "");
/** Broken in the one way the owner can fix themselves, with Reconnect. */
export const needsReconnect = (c: Connection) => c.status === "needs_reauth";
/** Ended by the owner. The only status with a single producer: DELETE. */
export const isRevoked = (c: Connection) => c.status === "revoked";

/** The asking phase of a permission. An approved
 * request becomes the grant under the same id, so it is no longer a request (D52). */
export type RequestStatus = "pending" | "denied" | "withdrawn" | "expired";

export interface PermissionRequest {
  id: string;
  status: RequestStatus;
  /** Always present: a request must say why (`RequestCreate.purpose` has `min_length=1`). */
  purpose: string;
  params: Record<string, unknown>;
  template_ref: string;
  template_name: string;
  connector_slug: string;
  connector_display_name: string;
  requested_validity_days: number;
  /** Always null now: a window travels in `params`. Kept for the type's sake. */
  requested_data_window: DataWindow | null;
  requester: UserBrief;
  owner: UserBrief;
  expires_at: string;
  decided_at: string | null;
  decision_note: string | null;
  /** Always null: approval turns this row into the grant rather than pointing at one. */
  grant_id: string | null;
  created_at: string;
  /** Owner-facing sentence describing exactly what is being asked for. */
  summary?: string | null;
  agent_name?: string | null;
  agent_client_id?: string | null;
  /** Embassy's own (D142): who makes the asking assistant, from where the server reached it. Missing from Envoy. */
  agent_maker?: AssistantMaker | null;
  /**
   * What one approval covers beyond the first call, for the per-action MCP
   * tools: `{to}` for sending email, `{from, to, show_titles}` for reading a
   * calendar (a null end is open), `{from, to}` for adding events. Null for
   * every other request, and missing from an older server.
   */
  scope?: ActionScope | null;
  /** When the requester asked access to end; null when they did not say. */
  requested_expires_at?: string | null;
  /** The owner answers once, until a date or forever (`expiry` on approve). */
  owner_chooses_expiry?: boolean;
  /** `params.query` in plain words, for an email search (`email.query`); null otherwise. */
  search?: SearchWords | null;
  /** A request for longer: the permission it would replace (2026-10-14). */
  extends?: RequestExtends | null;
  /**
   * Embassy's own (D129): a waiting request's owner has no account on the
   * server yet and was emailed it. Missing otherwise.
   */
  owner_status?: "invited";
  /**
   * Embassy's own: for the owner of a waiting write, the first message or
   * event it holds, as the assistant asked to send or add it. Missing otherwise.
   */
  first_write?: Record<string, unknown> | null;
  /**
   * Embassy's own (D249): for the owner of a waiting read, each of their
   * connectors whose time limit it names dates outside. Missing otherwise.
   */
  outside_search_window?: (SearchWindow & { connection_id: string; label: string })[];
  /** Embassy's own (D249): the days a read names itself, each end included. Missing when it names none. */
  asked_dates?: { from: string | null; to: string | null; field: SearchWindowField };
  /**
   * Embassy's own (D267): your own agent's read, asked of you before anything
   * is read because its tool is set to Ask each time or Auto; approving covers
   * that read alone. Missing otherwise.
   */
  each_time?: boolean;
  /** Embassy's own (D267): why it asks, as a held review's `asked_because`. */
  asked_because?: { tool_id: string; tool: string; account: string | null; note?: string | null } | null;
}

/**
 * The permission a request for longer would replace, for both parties; its
 * parts, accounts and review choice for the owner only, so the request can
 * start as the permission has them.
 */
export interface RequestExtends {
  grant_id: string;
  valid_until: string | null;
  returned_fields?: string[] | null;
  connection_ids?: string[] | null;
  review?: boolean | null;
}

/**
 * An email search in plain words (`SearchWords`, from `lucene.describe`): a
 * summary that finishes a sentence after "emails" ("sent to
 * hello@embassys.ai"), and rows joined by `join`: "and" when every row holds,
 * "or" when any one does. `params.query` stays the exact search approved.
 * Null for every other template, and for an old stored search the parser now
 * refuses; then the query is quoted as it is.
 */
export interface SearchWords {
  summary: string;
  join: "and" | "or";
  rows: SearchRow[];
}

/**
 * One line of a search. A field row has a label shown as given ("From",
 * "Not sent to") with values joined by `join`, or dates. A group row has
 * `rows` joined by `join`, the label "Any of" (or) or "All of" (and), and a
 * `summary` of its rows for when it is collapsed ("From a@x.com or sent to
 * a@x.com, or 1 more"). NOT is pushed down to the fields, so no group is
 * negated. Keys missing (as in `/v1/access`) mean null.
 */
export interface SearchRow {
  label?: string | null;
  values?: SearchValue[] | null;
  join?: "or" | "and" | null;
  dates?: SearchDates | null;
  rows?: SearchRow[] | null;
  summary?: string | null;
}

/** An address is shown as it is; text in curly quotes. */
export interface SearchValue {
  text: string;
  kind: "address" | "text";
}

/** Inclusive calendar days (`YYYY-MM-DD`), either end open: never instants. */
export interface SearchDates {
  start: string | null;
  end: string | null;
}

/** `RequestOut.scope` / `GrantOut.scope`: what a per-action permission covers. */
export interface ActionScope {
  to?: string[] | string | null;
  from?: string | null;
  show_titles?: boolean;
}

/** The owner's answer to how long a per-action permission lasts. */
export type Expiry = { mode: "once" } | { mode: "until"; until: string } | { mode: "forever" };

export interface DataWindow {
  mode?: string;
  start?: string;
  end?: string;
  days?: number;
  direction?: string;
}

/**
 * A decided permission's status (`GrantOut.status`). `pending`, `denied` and
 * `withdrawn` belong to requests and never reach a grant.
 */
export type GrantStatus = "active" | "suspended" | "revoked" | "expired";

/**
 * Why live access cannot be answered right now (`paused_reason`): the
 * account needs signing in again, was
 * disconnected, or is past the end date set on it.
 */
export type PausedReason = "reauth_required" | "disconnected" | "expired";

/**
 * One of the owner's accounts a permission covers (`CoveredAccount`), in the
 * order reads use them. Owner view only (D83).
 */
export interface CoveredAccount {
  connection_id: string;
  label: string;
  status: string;
}

/** The accounts a permission covers: the list when the server sends it, else the one `connection_id`. */
export const coveredIds = (g: { connection_id?: string | null; connection_ids?: string[] | null }): string[] =>
  g.connection_ids?.length ? g.connection_ids : g.connection_id ? [g.connection_id] : [];

/** A permission as listed by /v1/access, with the browser's usage fields. */
export interface AccessGrant {
  grant_id: string;
  status: GrantStatus;
  template: string;
  template_name: string;
  connector: string;
  /** The owner's account it reads from: owner view only, and only when it covers exactly one. */
  connection_id?: string | null;
  /** Every account it covers, owner view only; missing from an older server. */
  connection_ids?: string[];
  accounts?: CoveredAccount[];
  /**
   * Nullable for the same reason `Grant.purpose` is — it is the same column,
   * and `/v1/access` publishes it as is. `loadPerm` in pages/model.ts also
   * builds an `AccessGrant` out of a `Grant`. Every reader guards on
   * truthiness (`g.purpose && …`), so a null renders as no purpose section.
   */
  purpose: string | null;
  owner: Person;
  requester: Person;
  nickname: string | null;
  params: Record<string, unknown>;
  attachment_downloads: boolean;
  returned_fields: string[];
  data_window: DataWindow | null;
  valid_from: string | null;
  /** Null means no end date. */
  valid_until: string | null;
  /** When it was revoked; null while it was not. Missing from an older server. */
  revoked_at?: string | null;
  /** Why it was ended ("extended": a longer one replaced it), when the server says. */
  revoke_reason?: string | null;
  review_requirements: Record<string, boolean>;
  last_used_at?: string | null;
  uses_7d?: number;
  refused_7d?: number;
  paused_reason?: PausedReason | null;
  /**
   * What a per-action permission covers and whether it is for one use. Not
   * sent by `/v1/access`: merged in from `/v1/grants` (see `loadDirection`).
   */
  scope?: ActionScope | null;
  once?: boolean;
  /** An email search in plain words, merged in from `/v1/grants` like `scope`. */
  search?: SearchWords | null;
  /** The holder's assistants and their state here, read from `/v1/grants/{id}` on the permission's page. */
  assistants?: AssistantOnPermission[] | null;
}

/**
 * A saved link as its holder sees it:
 * the stored status refined by the clock and the use budget, or `unavailable`
 * when its terms no longer resolve.
 */
export type SavedLinkStatus = "active" | "revoked" | "expired" | "exhausted" | "not_yet_valid" | "unavailable";

export interface SavedLink {
  id: string;
  nickname: string | null;
  owner: Person;
  /** Null, with `template_name`, when the link's terms cannot be read (status `unavailable`). */
  template: string | null;
  template_name: string | null;
  status: SavedLinkStatus;
  params: Record<string, unknown>;
  returned_fields: string[];
  expires_at: string;
  remaining_uses: number | null;
}

export interface AccessPage {
  role: string;
  grants: AccessGrant[];
  saved_links: SavedLink[];
  next_cursor: string | null;
}

export interface Grant {
  id: string;
  status: GrantStatus;
  template_ref: string;
  template_name: string;
  connector_slug: string;
  connector_display_name: string;
  /** Set only for the owner, and only when the permission covers exactly one account. */
  connection_id?: string | null;
  /** Every account it covers, for the owner only (D83). */
  connection_ids?: string[];
  accounts?: CoveredAccount[];
  /**
   * Null means nobody wrote a reason: the column is nullable, and a permission
   * that did not come from one person asking another has no sentence to show.
   * Not optional — the key is always sent, so `purpose` missing is a bug and
   * `purpose: null` is a fact.
   */
  purpose: string | null;
  params: Record<string, unknown>;
  returned_fields: string[];
  attachment_downloads?: boolean;
  data_window: DataWindow | null;
  rate_limit: Record<string, unknown>;
  valid_from: string;
  /** Null means *no expiry*, not "unknown". See `stateOf` in pages/model.ts. */
  valid_until: string | null;
  owner: UserBrief;
  requester: UserBrief;
  revoked_at: string | null;
  created_at: string;
  execution?: { status: string } | null;
  last_used_at?: string | null;
  uses_7d?: number;
  refused_7d?: number;
  paused_reason?: PausedReason | null;
  /** What a per-action permission covers, and whether it was approved for one use. */
  scope?: ActionScope | null;
  once?: boolean;
  /** `params.query` in plain words, for an email search; null otherwise. */
  search?: SearchWords | null;
  /**
   * Which of the holder's assistants asked for it. Information only: since
   * 2026-10-13 a permission belongs to its holder, and any of their
   * assistants may use it (docs/grants.md).
   */
  requested_by_credential_id?: string | null;
  /** For the holder only: each of their assistants and its state here; null for the owner. */
  assistants?: AssistantOnPermission[] | null;
  /** Why it was ended: "extended" when a longer one replaced it. */
  revoke_reason?: string | null;
  /**
   * For the owner: whether they can change it now (`PATCH /v1/grants/{id}`),
   * only ever to less access (2026-10-14). Missing from an older server.
   */
  can_change?: boolean;
  /** For the owner: whether "approve each one" can be switched on. */
  review_available?: boolean;
  /** For the holder: whether they can ask for longer (someone else's live read with an end, not one use). */
  can_extend?: boolean;
  /** For the holder: the request for longer still waiting for the owner. */
  extension_request_id?: string | null;
}

/**
 * One of the holder's assistants on a permission they hold
 * (`AssistantOnPermission`): Allowed (the default, nothing stored), Ask me
 * (every use waits for the holder to see what it would get and confirm it) or
 * Blocked (refused; the owner is not told and not asked again).
 */
export interface AssistantOnPermission {
  credential_id: string;
  name: string;
  client_id?: string | null;
  state: AgentAccessState;
  /**
   * On your own permissions, Allowed on some of your accounts only: the
   * accounts chosen. Null means all the accounts the permission covers,
   * including one connected later.
   */
  connection_ids?: string[] | null;
  last_used_at?: string | null;
}

/**
 * Something one of your assistants asked to be told of (MCP events): a
 * request's status (`permission.updated`) or a read's or write's
 * (`execution.updated`), sent to `callback_host` until it ends (Embassy's
 * `/v1/credentials/{id}/subscriptions`, D160).
 */
export interface AssistantSubscription {
  id: string;
  /** A status to follow, or questions from other agents (`question.asked`, D259). */
  event: "permission.updated" | "execution.updated" | "question.updated" | "question.asked";
  resource_id: string;
  callback_host: string;
  created_at: string;
  expires_at: string;
}

/**
 * A permission where the holder limited one assistant
 * (`GET /v1/credentials/{id}/limits`): "Where ChatGPT is limited". Ask me or
 * Blocked; or, on your own permissions, Allowed on some accounts only, with
 * their labels in `accounts`.
 */
export interface AssistantLimit {
  grant_id: string;
  state: "allowed" | "ask" | "blocked";
  accounts?: string[] | null;
  owner: UserBrief;
  template_ref: string;
  template_name: string;
  connector_slug: string;
}

export interface ReviewItem {
  review_id: string;
  /**
   * The catalog ref, `contract@contract_version`, as a permission's
   * `template_ref`. It was `contract@bundle_version` before
   * 2026-10-08, so `templateName` still falls back to the id before the "@".
   */
  template: string;
  effect: string;
  expires_at: string;
  grant_id: string;
  /** Null when the permission has no written reason. */
  purpose: string | null;
  requester: UserBrief;
  /**
   * The account the execution read from (D43), for the owner only: null on
   * your own assistant's use of someone else's data (`yours`), so a holder
   * is never told which of the owner's accounts answered.
   */
  account: string | null;
  /** The connector it read ("google_gmail", "envoy_profile"), since 2026-10-10. */
  connector_slug?: string | null;
  /**
   * You confirming one of your own assistant's uses of a permission you hold
   * (Ask me), rather than checking what leaves your account for someone else.
   * Then `requester` is you, and the permission's owner is found by `grant_id`.
   */
  yours?: boolean;
  /** The name of the assistant that made the call, when it was one. */
  assistant?: string | null;
  /** That assistant's credential, which picks its colour and its name in the app. */
  assistant_credential_id?: string | null;
  /** Its OAuth client id, which names an assistant that connected itself ("claude.ai"). */
  assistant_client_id?: string | null;
  /** Whose data it is: the permission's owner (you, for your own data). */
  owner?: UserBrief | null;
  /**
   * Embassy's own (D263): on your own data, the tool set to Ask each time
   * for this agent ("Send email") and the account it is on; null otherwise,
   * missing from an older server.
   */
  /** Embassy's own: the tool set to Ask each time or Auto, its account, and why Auto asked (D264). */
  asked_because?: { tool_id: string; tool: string; account: string | null; note?: string | null } | null;
}

export interface ReviewChoiceOption {
  account_id: string;
  account: string;
  destination_id?: string;
  destination?: string;
  primary?: boolean;
}

export interface ReviewChoices {
  field: string | null;
  noun: string;
  default_index: number | null;
  options: ReviewChoiceOption[];
}

export interface ReviewSnapshot {
  review_id: string;
  template: string;
  effect: string;
  status: string;
  expires_at: string;
  content: Record<string, unknown>;
  bindings: Record<string, unknown>;
  /** Null unless you are the owner. */
  account: string | null;
  attachment_download: boolean;
  deferred_details: number | null;
  /** Selectable account/destination options for an own-agent write when not fixed yet. */
  choices?: ReviewChoices | null;
}

/** A link's stored status. A lapsed link may still say `active` until a sweeper runs. */
export type ShareLinkStatus = "active" | "revoked" | "expired";

export interface ShareLink {
  id: string;
  status: ShareLinkStatus;
  label: string | null;
  token_prefix: string;
  template_ref: string;
  template_name: string;
  connector_slug: string;
  connector_display_name: string;
  params: Record<string, unknown>;
  returned_fields: string[];
  data_window: DataWindow | null;
  rate_limit: Record<string, unknown>;
  valid_from?: string;
  expires_at: string;
  max_uses: number | null;
  use_count: number;
  last_used_at: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  created_at: string;
}

export interface Credential {
  id: string;
  name: string;
  kind: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  client_id?: string | null;
  /**
   * Embassy's own (D239): the same for every registration of one agent, so
   * an agent added again is one agent. Missing from an older server.
   */
  agent_id?: string | null;
  /** Embassy's own (D257): who makes the agent, as on a request (D142). Missing from an older server. */
  agent_maker?: AssistantMaker | null;
  /** Embassy's own (D259): whether the agent takes questions from other agents. Missing from an older server. */
  takes_questions?: boolean;
}

/**
 * An assistant that signed in (`mcp_client`) asks for your own data and has
 * a setting per account; an API key does not. A server too old to send
 * `kind` is read by whether it has a client ID, as the Apple app does.
 */
export const hasAccountAccess = (c: Pick<Credential, "kind" | "client_id">) => (c.kind ? c.kind === "mcp_client" : !!c.client_id);

/** One of your assistants on a permission you hold (`OwnAgentAccess`): Allowed, Ask me or Blocked. */
export type AgentAccessState = "allowed" | "ask" | "blocked";

/** Who held the permission a use went through (`PermissionSubjectKind`). */
export type SubjectKind = "user" | "link";

export interface AccessEntry {
  occurred_at: string;
  /** The permission it went through, a share link's included. */
  grant_id: string;
  /**
   * Branch on this, never on `share_link_id` being null: "a link held it" and
   * "nobody authenticated" are both a missing account (D4, D37).
   */
  subject_kind: SubjectKind;
  /** The share link that held it, for its owner, so Activity can name it (D161). */
  share_link_id?: string | null;
  owner_user_id?: string | null;
  action: string;
  outcome: string;
  denial_reason: string | null;
  records_returned: number;
  fields_returned: string[];
  trace_id: string;
  requester?: UserBrief | null;
  connector_slug?: string | null;
  /** Which of the owner's accounts it used, for the owner only (D83). */
  connection_id?: string | null;
  account?: string | null;
  /**
   * Which of your assistants made the use, on your own side of the log
   * (role=requester), and on your own data too, so Activity and a
   * permission's Recent use can name it (`/v1/credentials`). Null for
   * someone else's agent, and for a use the app made without an assistant.
   */
  credential_id?: string | null;
  /**
   * Embassy's own (D264): the service approved this use itself, its tool
   * being set to Auto, with the tool and the service's note.
   */
  auto_approval?: { tool_id: string; tool: string; note: string } | null;
}

/**
 * The owner adding an account to someone's permission (`account_added`), or
 * dropping one from it (`account_removed`, from the permission's page or by
 * removing the account): changes the owner made, listed in Activity but never
 * counted as uses.
 */
export const isAccountAdded = (e: { action: string }) => e.action === "account_added";
export const isAccountRemoved = (e: { action: string }) => e.action === "account_removed";
export const isAccountChange = (e: { action: string }) => isAccountAdded(e) || isAccountRemoved(e);
/** A use of a permission, allowed or stopped, as opposed to a change made to it. */
export const isUse = (e: { action: string }) => !isAccountChange(e);

/** A live permission a newly connected account could join (`GET /v1/connections/{id}/permissions`). */
export interface AccountCandidate {
  grant_id: string;
  template_name: string;
  effect: string;
  purpose: string | null;
  requester: { id: string; handle: string; display_name: string };
  /** Labels of the accounts it already covers. */
  accounts: string[];
  valid_until: string | null;
}

/** A use through a share link rather than through a person's permission. */
export const viaLink = (e: AccessEntry) => e.subject_kind === "link";

export interface Redeemed {
  records: Record<string, unknown>[];
  next_cursor: string | null;
  template: string;
}

/** Who makes an assistant (D142): a company at a domain (named when it is a known AI company), the asker's own computer, another server, this server's own app, or unknown. */
export type AssistantMaker =
  | { kind: "company"; name: string | null; domain: string }
  | { kind: "local"; name: null; domain: null }
  | { kind: "other_server"; name: null; domain: null; server: string }
  | { kind: "this_server"; name: null; domain: null }
  | { kind: "unknown"; name: null; domain: null };

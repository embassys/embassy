/**
 * How a connector plugs into a server.
 *
 * A connector is one package exporting `defineConnector({...})` with three parts:
 *
 * 1. `settings` and `auth`: what the admin provides (for Google, an OAuth client)
 *    and how an owner connects an account (authorize, exchange, refresh, identify).
 * 2. `capabilities`: the operations it serves, each with a kind, an effect and
 *    input and output schemas. Permissions and MCP tools are built from these.
 * 3. `run` on each capability: turns an approved input into provider calls and
 *    returns canonical records, which the one MCP App card (`@embassys/card`) draws.
 *
 * Core, API and MCP code read connectors only through the registry, so adding
 * one never changes them.
 */
import type * as z from 'zod';
import type { DeclaredRefusal } from './errors.ts';
import type { Fetch, HttpClient, MapError } from './http.ts';
import type { Kind, KindId } from './kinds.ts';
import type { WindowDays, WindowRule } from './windows.ts';

export type { Fetch } from './http.ts';

/** The field names of an object type; any name for one whose keys are not known. */
export type FieldOf<T> = string extends keyof T ? string : Extract<keyof T, string>;

/** The field names of an object type that hold an array: where a read's records are. */
export type ArrayFieldOf<T> = string extends keyof T
  ? string
  : {
      [K in Extract<keyof T, string>]-?: NonNullable<T[K]> extends readonly unknown[] ? K : never;
    }[Extract<keyof T, string>];

/** The tokens of one connected account. */
export interface OAuthTokens {
  accessToken: string;
  /** Null when the provider sent none; after a refresh that means keep the old one. */
  refreshToken: string | null;
  /** When the access token expires; null when the provider did not say. */
  expiresAt: Date | null;
  scopes: string[];
}

/** Who the connected account is, as the provider names it. */
export interface AccountIdentity {
  /** The provider's stable account ID (never an email address). */
  subject: string;
  /** Display text only, usually the email address. */
  label: string;
}

export interface AuthorizeInput<Settings> {
  settings: Settings;
  redirectUri: string;
  state: string;
  /** PKCE S256 challenge for this attempt. */
  codeChallenge: string;
  /**
   * The kinds of data to ask access for: every kind the connector has, or the
   * one a person picked in the apps, which connect one product at a time.
   */
  kinds: KindId[];
}

export interface ExchangeInput<Settings> {
  settings: Settings;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  /** The server's clock, for when the tokens expire; the real time when left out. */
  now?: Date | undefined;
}

/**
 * What an auth strategy's accounts can do, which the core asks instead of
 * naming the strategy. Each has the default of an account a provider serves.
 */
export interface AuthTraits {
  /**
   * Whether a run's answer comes back within the call. False where the
   * owner's device answers, perhaps later: the call then returns waiting
   * with a handle that follows it (D19). Defaults to true.
   */
  answersAtOnce?: boolean;
  /**
   * Whether the account itself can hold a read until its owner checks it, as
   * a phone shows its owner the answer before sending it (D54), so the read
   * need not be kept to wait for them. Defaults to false.
   */
  canHold?: boolean;
}

/** OAuth 2.0 authorization code flow with PKCE, the way most providers connect. */
export interface OAuthConnectorAuth<Settings> extends AuthTraits {
  type: 'oauth2';
  authorizeUrl(input: AuthorizeInput<Settings>): string;
  exchange(input: ExchangeInput<Settings>, fetch: Fetch): Promise<OAuthTokens>;
  refresh(
    input: { settings: Settings; refreshToken: string; now?: Date | undefined },
    fetch: Fetch,
  ): Promise<OAuthTokens>;
  identify(input: { accessToken: string }, fetch: Fetch): Promise<AccountIdentity>;
  /** The scopes `authorizeUrl` asks for these kinds of data. */
  scopes?(kinds: KindId[]): string[];
  /**
   * Refuses an account whose consent lacks what the connector needs for the
   * kinds asked for; returns a reason or null.
   */
  checkScopes?(scopes: string[], kinds: KindId[]): string | null;
  /** Revokes the provider's consent on disconnect, when the provider supports it. */
  revoke?(input: { token: string }, fetch: Fetch): Promise<void>;
  /**
   * Where an owner removes the app's access at the provider themselves, for a
   * provider that cannot revoke it (no `revoke`): named when they disconnect.
   */
  accessPages?: AccessPage[];
}

/** A page at the provider where an owner removes the app's access, for one kind of account. */
export interface AccessPage {
  /** The kind of account it is for, such as `personal account`. */
  label: string;
  url: string;
}

/**
 * A connector whose account is one of the owner's own devices, such as a phone
 * that reports where it is (`connect: device` in the catalog): connected and
 * named on the device itself, with no provider, token or consent screen.
 */
export interface DeviceConnectorAuth extends AuthTraits {
  type: 'device';
  /** A device answers when its owner opens it, which may be after the call. */
  answersAtOnce: false;
  /** The phone shows its owner a read they check before it answers. */
  canHold: true;
}

/** Where every call to the provider carries an account's API key. */
export interface KeyPlacement {
  /** In a header, or in the query. */
  in: 'header' | 'query';
  /** The header's or the query parameter's name, such as `Authorization` or `api_key`. */
  name: string;
  /** The value sent for a key, such as `Bearer <key>`. */
  format(key: string): string;
}

/**
 * An account connected with an API key its owner makes at the provider and
 * types into a page the server serves: no redirect, no refresh. The key is
 * kept as an access token would be, sealed by the vault.
 */
export interface ApiKeyConnectorAuth extends AuthTraits {
  type: 'api_key';
  /** What the key is called where the owner types it: `Cloudflare API token`. */
  label: string;
  /** How to make a key, shown beside the field. */
  help?: string;
  placement: KeyPlacement;
  /** Who the account is, read with the key; a key the provider refuses throws `reconnect_required`. */
  identify(input: { key: string }, fetch: Fetch): Promise<AccountIdentity>;
}

export type ConnectorAuth<Settings> =
  | OAuthConnectorAuth<Settings>
  | DeviceConnectorAuth
  | ApiKeyConnectorAuth;

/** An auth strategy's traits, with the defaults filled in. */
export function authTraits(auth: AuthTraits): Required<AuthTraits> {
  return { answersAtOnce: auth.answersAtOnce ?? true, canHold: auth.canHold ?? false };
}

/**
 * Asks the device a device connector's account is, for one run (D19). The
 * server stores the question, the device fetches it and answers, and the
 * answer is stored only encrypted to a key the assistant holds.
 */
export interface DeviceAsker {
  /**
   * The device's answer to `question`, which the device is shown. When the
   * device has not answered within a few seconds, this throws and the call
   * returns waiting; a later call that follows it gets the same answer here.
   *
   * Null when the device did not answer in time and the ask was withdrawn:
   * with `withdrawIfLate`, or in a read of several accounts, which does not
   * wait for one of them.
   */
  ask(question: Record<string, unknown>, options?: DeviceAskOptions): Promise<DeviceReply | null>;
}

export interface DeviceAskOptions {
  /**
   * Reads the answer to the ask this handle names, from an earlier reply to
   * the same question, instead of asking the device again: a next page.
   */
  follow?: string | undefined;
  /**
   * For a change, which must not happen once the call has ended: a device
   * that has not answered within a few seconds has its ask withdrawn, and
   * `ask` gives null instead of the call returning waiting.
   */
  withdrawIfLate?: boolean | undefined;
}

/** A device's answer, and the handle that reads it again (`DeviceAskOptions.follow`). */
export interface DeviceReply {
  answer: Record<string, unknown>;
  /** The question the device answered: on a follow, the one first asked. */
  question: Record<string, unknown>;
  handle: string;
}

/**
 * What a capability's `run` gets: the account, a fresh token and a fetch. A
 * device connector's runs get `DeviceRunContext`, which can ask the device.
 */
export interface RunContext<Settings> {
  settings: Settings;
  account: AccountIdentity;
  /**
   * A fresh access token for the account. Where a deployment's credential
   * broker holds the account's credentials, there is none to give, and this
   * throws: call the provider through `http`, which the broker signs.
   */
  accessToken(): Promise<string>;
  /**
   * The provider's API: adds the account's token, follows no redirect, and
   * keeps the limits of one provider call (15 seconds, 1 MiB unless the call
   * allows more, one retry of a read). Use it rather than `fetch`.
   */
  http: HttpClient;
  /** The fetch provider calls go through, without the token or the limits `http` adds. */
  fetch: Fetch;
  /** The current time, injectable so windows are testable. */
  now(): Date;
  /** Aborts provider calls when the caller gives up. */
  signal?: AbortSignal;
  /**
   * For a write held for someone to confirm: its operation ID, the same on
   * every attempt of this write and never on another (D244). Pass it to the
   * provider as its idempotency key where it takes one (a client-made event
   * ID, `transactionId`, `X-Request-Id`), so a write sent twice is done once;
   * `Capability.reconcile` finds the write by it. Left out on the owner's own
   * writes, which are not kept.
   */
  operationId?: string;
  /**
   * The owner's choices for this account (`Capability.bindings`), such as
   * which calendar: as approved, or each option's default on the owner's own
   * calls. The core always sets it; a connector's own tests may leave it out.
   * Read one with `binding`, which types it.
   */
  bindings?: Record<string, unknown>;
  /**
   * The owner's choice for one of the capability's binding options, typed by
   * the option and read with its `schema`: `context.binding(CALENDARS)` is a
   * list of calendar IDs. A value the schema does not take, or none, reads as
   * the option's default.
   */
  binding<Option extends BindingOption>(option: Option): BindingValue<Option>;
  /**
   * The days this read keeps to (D249): the search window the owner set on
   * this kind of data on this account, resolved for today, or none when it
   * has none or the owner approved this call's own time outside it. A read
   * keeps both what it asks the provider and the records it returns to it;
   * the SDK's email, calendar, documents and tasks reads do.
   */
  window?: WindowDays | null;
  /**
   * Staged attachment uploads resolved by the core for a write whose capability
   * declares `uploads` (D259), in the order the call named them. Each file's
   * bytes have been verified against the SHA-256 recorded when the write was held.
   */
  uploads?: readonly ResolvedUpload[];
}

/** One writable destination inside an account, such as a calendar. */
export interface WriteDestination {
  /** Stable provider ID (`primary` for the account's main calendar). */
  id: string;
  /** Human-readable name shown when choosing, such as `Work` or `Family`. */
  label: string;
  /** Whether this is the account's primary/default destination. */
  primary?: boolean;
}

/**
 * For writes whose accounts can hold several writable destinations (such as
 * calendars inside a calendar account): lists them for one account, primary
 * first. Only used on the owner's own writes; someone else's permission fixes
 * the destination via `binding` at approval time.
 */
export interface WriteDestinations<Settings> {
  /** Optional input field on the capability that names a destination (e.g. `calendar`). */
  inputField: string;
  /** The list binding (`max: 1`) overridden on the owner's own writes (e.g. `CALENDARS`). */
  binding: ListBinding;
  /** Plain singular noun shown in prompts, e.g. `calendar`. */
  noun: string;
  /** Lists writable destinations on this account, primary first. */
  list(context: RunContext<Settings>): Promise<WriteDestination[]>;
}

/** One staged attachment resolved by the core for a write run (D259). */
export interface ResolvedUpload {
  id: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  /** Reads the file's bytes from the blob store and checks its SHA-256. */
  content(): Promise<Uint8Array<ArrayBuffer>>;
}

/** Declares how a write capability accepts staged attachment uploads (D259). */
export interface UploadSpec {
  /** Input field carrying file metadata (`[{ filename, media_type, size_bytes }]`) to request upload URLs. */
  requestField: string;
  /** Input field carrying uploaded attachment IDs (`string[]`) once bytes have been uploaded. */
  idsField: string;
  /** Maximum number of files per call. */
  maxFiles: number;
  /** Maximum combined raw bytes across all files in one call. */
  maxTotalBytes: number;
}

/** What a device connector's `run` gets: also the device to ask, which the core always sets. */
export interface DeviceRunContext<Settings> extends RunContext<Settings> {
  device: DeviceAsker;
}

/** The context the runs of a connector with this auth get. */
export type RunContextOf<Settings, Auth> = Auth extends DeviceConnectorAuth
  ? DeviceRunContext<Settings>
  : RunContext<Settings>;

/**
 * A choice only the owner makes, on approving, for each account: the client
 * API's `bindings` options (`contracts/catalog`). The assistant never names it;
 * the run reads the approved value with `RunContext.binding`. Made with
 * `listBinding` or `choiceBinding`, which give it the `schema` that types it.
 */
export type BindingOption = ListBinding | ChoiceBinding;

interface BindingBase<Name extends string, Value> {
  name: Name;
  /** What the owner's own calls use, and the apps start with. */
  default: Value;
  /** What a run reads the approved value as (`RunContext.binding`); a value it refuses reads as `default`. */
  schema: z.ZodType<Value>;
}

/** A list of IDs, such as calendar IDs: 1 to `max`, each 1 to 512 characters. */
export interface ListBinding<Name extends string = string> extends BindingBase<Name, string[]> {
  type: 'list';
  max: number;
  /** The refusal for an ID with a control character, in the code the apps know. */
  invalid: DeclaredRefusal;
}

/** One of `choices`. */
export interface ChoiceBinding<
  Name extends string = string,
  Choice extends string = string,
> extends BindingBase<Name, Choice> {
  type: 'choice';
  choices: readonly Choice[];
}

/** What a binding option's value is at run time: a list option's IDs, or one of a choice's values. */
export type BindingValue<Option extends BindingOption> = Option['default'];

export type Effect = 'read' | 'write';

/**
 * How a read's results from several accounts of the same owner combine. The
 * core reads every account, concatenates the `records` arrays, tags each record
 * with its account and orders them by `orderBy`. Without it, a read on an owner
 * with several accounts must name one, like a write.
 */
export interface RecordList<In = Record<string, unknown>, Out = Record<string, unknown>> {
  /** The output field holding the records, for example `events`. */
  records: ArrayFieldOf<Out>;
  /**
   * What to order merged records by: a record field, or a function of the
   * record, giving an ISO 8601 date or date-time, or text.
   */
  orderBy?: string | ((record: Record<string, unknown>) => unknown);
  /** Orders by `orderBy` from the latest down, as mail is listed. */
  descending?: boolean;
  /** The input field taking a page cursor and the output field returning the next one. */
  cursor?: { input: FieldOf<In>; output: FieldOf<Out> };
  /** The input field taking how many records a page holds, so the owner's preview can ask for a few. */
  pageSize?: FieldOf<In>;
  /**
   * The record fields this input's result keeps out of sight, such as a busy
   * block's `id`: the core keeps the read by them and removes them before the
   * result leaves, so they are stored but never shown.
   */
  hidden?: (input: Record<string, unknown>) => string[];
}

/**
 * What one approval of a capability covers when another person's assistant
 * asks. The core applies the rule; a connector only names the input fields it
 * reads.
 *
 * - `exact`: those exact inputs, compared in one canonical form. Paging inputs
 *   listed in `ignore` are not part of what was approved. An input named in
 *   `narrower` also covers a narrower value (`Narrowing`, D248).
 * - `window`: a time range, open at either end. A call's range (`from` and `to`
 *   inputs; an open start is now, an open end `maxDays` later) must fall inside
 *   the approved one. With `titles`, the boolean input saying whether titles
 *   are shown is part of the approval: a range approved without titles never
 *   covers a call that shows them. Other inputs only narrow the read.
 * - `recipients`: writing to the addresses in the `to` input.
 * - `event_window`: adding events whose `from` and `to` inputs fall inside the
 *   approved range.
 */
export type ApprovalRule<Field extends string = string> =
  | { match: 'exact'; ignore?: Field[]; narrower?: Partial<Record<Field, Narrowing>> }
  | { match: 'window'; from: Field; to: Field; maxDays: number; titles?: Field }
  | { match: 'recipients'; to: Field }
  | { match: 'event_window'; from: Field; to: Field };

/**
 * How an approved input also covers a call asking for less (D248), so the
 * owner is not asked again for what they already shared:
 *
 * - `search`: an email search (`parseSearch`) covers any search that implies
 *   it (`searchImplies`): one that keeps it and adds conditions, drops
 *   alternatives, shortens a date range, or makes a word longer from its
 *   start, so `rep` covers `report` and `rep AND invoice` but not `prep`.
 * - `words`: words to find cover words that start with them: each approved
 *   word begins one of the call's words.
 * - `optional`: an input left out of the approval (every project) covers any
 *   value; one approved with a value covers only that value.
 * - `from` and `to`: a day starting or ending a range (`YYYY-MM-DD`) covers a
 *   later start or an earlier end; one left out of the approval covers any,
 *   and one approved covers none left out (D249).
 */
export type Narrowing = 'search' | 'words' | 'optional' | 'from' | 'to';

export interface Approval<Field extends string = string> {
  rule: ApprovalRule<Field>;
  /**
   * One approval covers exactly one of the owner's accounts, such as the one
   * device that answers where its owner is. Approving more is
   * refused with `refusal` and `message`; the owner's own assistant is not
   * approved at once while several could answer. Left out, an approval
   * covers any number.
   */
  oneAccount?: { refusal: DeclaredRefusal; message: string };
  /**
   * The longest one approval for someone else lasts, in days, such as a
   * week for where the owner is. Approving for longer, or forever, gives
   * this long, and the holder cannot ask for longer than it. The owner's own
   * assistants are not limited. Left out, the server's own limits apply.
   */
  maxDays?: number;
  /**
   * What the owner is asked, after the asker's name: "wants to see your
   * calendar events". Never includes inputs.
   */
  asks: string;
  /** The purpose shown when the assistant gives none: "See your calendar events". */
  purpose: string;
  /**
   * For writes: what the owner sees before confirming one, as labelled lines
   * (`To`, `Subject`, `When`). Left out, the inputs are listed as they are.
   */
  preview?: (input: Record<string, unknown>) => PreviewLine[];
}

/**
 * A done write as the card reads it: the receipt goes in `data`, `kind`
 * names the operation, and `written` is the record the write made.
 */
export interface WriteView {
  /** The operation, the card's `view.kind`: `documents.append`. */
  kind(input: Record<string, unknown>): string;
  /** What was written, in the contract's record fields, with `id` equal to the receipt's. */
  written?(
    input: Record<string, unknown>,
    receipt: Record<string, unknown>,
  ): Record<string, unknown>;
}

/** One line of a write's preview. */
export interface PreviewLine {
  label: string;
  value: string;
}

/**
 * How a read is kept for 10 minutes (D29): only its records' `id`s and a digest
 * of what was returned are stored, never content. Following the request reads
 * the same records again by ID, and opening one (`get_record_details`) reads
 * that record in full; either is refused when the provider now returns
 * something else. Needs `list`, and an `id` on every record.
 */
export interface KeptRead<Settings, In = Record<string, unknown>> {
  /**
   * Reads these records again by ID with the same input, and returns the
   * output `run` returned for them, in this order and with the same other
   * fields. `full` names the records `run` returned in full (an email's body).
   * Leaves out a record that is gone.
   */
  recall(
    context: RunContext<Settings>,
    input: Record<string, unknown>,
    kept: { ids: string[]; full: string[] },
  ): Promise<Record<string, unknown>>;
  /**
   * An input field that names one of the read's records by its ID to open it in
   * full (`read_doc`'s `document`): from a kept read of the same assistant that
   * lists it, or else from the read run without the field. A record no such
   * read lists is refused. Needs `details`.
   */
  opens?: FieldOf<In>;
  /** Whether `run` returned this record in full; left out, every record is. */
  full?(record: Record<string, unknown>): boolean;
  /** For records `run` returns only in part: how one opens in full. */
  details?: {
    /**
     * The record fields opening adds or that may change meanwhile (`body`,
     * `modified_at`): an opened record must equal the listed one without them.
     */
    fields: string[];
    /**
     * What the assistant is told to do with records shown in part, in place
     * of opening them with `get_record_details`, in the words assistants already
     * know for its kind.
     */
    step?: string;
    /** The record with this ID in full, as `run` returns a full one. */
    open(
      context: RunContext<Settings>,
      input: Record<string, unknown>,
      id: string,
    ): Promise<Record<string, unknown>>;
  };
  /** For records with files: how `get_attachment_download` reads one. Needs `details`. */
  files?: RecordFiles<Settings>;
}

/** The largest file `get_attachment_download` hands over. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** One file of a record, read for download. */
export interface RecordFile {
  filename: string;
  mimeType: string;
  /** Bytes, as the provider lists it. */
  size: number;
  /** Its content; only read once the size is allowed. */
  content(): Promise<Uint8Array<ArrayBuffer>>;
}

/** For records that carry files (an email's attachments): how one is downloaded. */
export interface RecordFiles<Settings> {
  /**
   * The record with this ID in full, as `details.open` returns it, and its
   * file at `index` in the order the record lists them, or null when it has
   * none there. One read of the provider, so the file is the record's own.
   */
  read(
    context: RunContext<Settings>,
    input: Record<string, unknown>,
    id: string,
    index: number,
  ): Promise<{ record: Record<string, unknown>; file: RecordFile | null }>;
}

export interface Capability<
  Settings,
  Input extends z.ZodObject = z.ZodObject,
  Output extends z.ZodObject = z.ZodObject,
  Context extends RunContext<Settings> = RunContext<Settings>,
> {
  /** Stable ID shared by every connector serving it, for example `calendar.events`. */
  id: string;
  /** The MCP tool that serves it, for example `read_calendar`. Same for every connector. */
  toolName: string;
  kind: KindId;
  effect: Effect;
  title: string;
  /**
   * The tool's name on its person's pages, where they set what their agents
   * may do with it, such as `Read emails` or `Send email`. Left out, `title`.
   */
  label?: string;
  /**
   * For a read whose input asks for more of each record, such as a calendar's
   * event titles: the boolean input that asks for it (anything but false
   * asks, as an approval's `titles` reads it), and the name of that second
   * tool on its person's pages (`Read event details`). A call asking for it
   * is that tool, which its person sets apart from the plain one.
   */
  detail?: { input: string; label: string };
  description: string;
  /**
   * Arguments, as an object. Tools add an `account` argument to pick one of the
   * owner's accounts, so a capability never defines `account` itself.
   */
  input: Input;
  output: Output;
  /** For reads: how results from several accounts combine. */
  list?: RecordList<z.input<Input>, z.output<Output>>;
  /** For reads: how a result is kept, so following it or opening a record reads by ID. */
  keep?: KeptRead<Settings, z.input<Input>>;
  /** What one approval covers when someone else's assistant asks for this. */
  approval: Approval<FieldOf<z.input<Input>>>;
  /**
   * Whether a share link can read it (reads only): false for what nobody
   * should answer for a stranger, such as where the owner is. Left out, true.
   */
  shareable?: boolean;
  /**
   * For a read on an account that holds it itself (`AuthTraits.canHold`, a
   * phone): whether its owner can check each result there before it goes,
   * as a phone's calendar shows them the events (D54). Left out, false.
   */
  ownerChecks?: boolean;
  /** The owner's choices on approving, for each account, such as which calendar. */
  bindings?: BindingOption[];
  /**
   * For writes whose accounts can hold several writable destinations (such as
   * calendars inside a calendar account): lists them for the owner's own writes.
   */
  destinations?: WriteDestinations<Settings>;
  /**
   * For reads whose records have a time, such as when an email came: how
   * they keep to the owner's search window (D249), which the run gets as
   * `RunContext.window`, and the time a call names itself. Left out, the
   * kind takes no window.
   */
  window?: WindowRule;
  /** For writes: how the card shows a done write. */
  view?: WriteView;
  /** For writes that accept staged file uploads (D259): which fields hold metadata and upload IDs. */
  uploads?: UploadSpec;
  /** What the MCP server's skill says about this tool; left out, the skill does not name it. */
  skill?: SkillHint;
  /**
   * For writes that change records the owner already has, such as an event:
   * those records as they are now, read with the owner's
   * account for the owner alone, so a request's preview shows what it would
   * change (`Access.preview`). Never run for the asking assistant.
   */
  targets?(context: Context, input: z.infer<Input>): Promise<Record<string, unknown>[]>;
  run(context: Context, input: z.infer<Input>): Promise<z.infer<Output>>;
  /**
   * For writes whose provider can find one by its operation ID
   * (`context.operationId`): what an earlier attempt of this write did, as
   * `run` would have returned it, or null when the provider never had it.
   * The server asks when a write's outcome is not known (D244); throw when
   * the provider cannot say yet. Left out, such a write stays unknown.
   */
  reconcile?(context: Context, input: z.infer<Input>): Promise<z.infer<Output> | null>;
}

/**
 * A tool's part of the MCP server's skill (`embassys-access`), which teaches
 * an assistant the tools this server offers. Each piece is a fragment of one
 * of the skill's sentences.
 */
export interface SkillHint {
  /** Where the tool comes in the skill's lists, lowest first. */
  order: number;
  /** After the tool's name in the list to pick from: its inputs and when to use it, such as "(a Lucene search in `query_search`)". */
  use: string;
  /** What it lets an assistant do, in the skill's description: the data for a read ("email"), the act for a write ("send email"). */
  does: string;
  /** What a request for it is about, when not `does`, such as "whereabouts"; writes add none. */
  about?: string;
  /** Text in its records that is untrusted, such as "email text". */
  untrusted?: string;
  /** Its records shown only in part, which open with `get_record_details`, such as "email bodies beyond the first few". */
  partial?: string;
}

/** A capability without what one connector does to serve it: a contract several share. */
export type CapabilityContract<
  Input extends z.ZodObject = z.ZodObject,
  Output extends z.ZodObject = z.ZodObject,
> = Omit<
  Capability<unknown, Input, Output>,
  'run' | 'keep' | 'bindings' | 'reconcile' | 'destinations'
>;

/**
 * Values the server fills into a setup step's text, links and copy fields,
 * written `{name}`. `project` is the provider project the admin picked in the
 * wizard (for Google, the Cloud project ID); links that use it work without it.
 */
export type SetupValue =
  | 'project'
  | 'serverName'
  | 'adminEmail'
  | 'redirectUri'
  /** The server's home page, privacy policy and terms, for a provider's consent screen. */
  | 'homePage'
  | 'privacyPolicy'
  | 'termsOfService';

/** A screenshot of the provider's page with the place to click marked on it. */
export interface SetupPicture {
  /** For example `image/webp`. */
  type: string;
  /** The image, base64-encoded. */
  data: string;
  width: number;
  height: number;
  /** What the picture shows, for screen readers. */
  alt: string;
}

/** One step in the provider's own console, shown as a page of the setup wizard. */
export interface SetupStep {
  /** Stable, used in links and the saved progress. */
  id: string;
  title: string;
  /** Plain-language instructions, one paragraph per line. */
  text: string[];
  /** The page to open; `{project}` is left out when the admin has not picked one. */
  link?: { label: string; url: string };
  /** Values the admin pastes into the provider's form. */
  copy?: { label: string; value: string }[];
  /** A shell command to paste instead of clicking, for steps that have one. */
  command?: string;
  picture?: SetupPicture;
  /** What the provider may show when this step is wrong, and what to do. */
  problems?: { message: string; fix: string }[];
}

/** The guided setup an admin follows to get a connector's settings (`SetupGuide`, D109). */
export interface ConnectorSetup {
  /** Shown first: what the admin will do and how long it takes. */
  intro: string[];
  /** The provider project the steps work in, asked once so links open the right one. */
  project?: {
    label: string;
    /** Validates what the admin types. */
    pattern: string;
    /** A new project's ID, with `{random}` replaced by six random letters and digits. */
    suggestion: string;
  };
  steps: SetupStep[];
  /** What people see when they connect, shown after the steps. */
  afterwards: string[];
  /** A small read the wizard runs on the admin's own account to show the settings work. */
  check?: { capability: string; input: unknown };
  /**
   * Explains a failed connect or check in terms of the steps: which step to
   * redo and why. Null leaves the generic message.
   */
  diagnose?(failure: { reason: string; detail?: string | undefined }): SetupDiagnosis | null;
}

export interface SetupDiagnosis {
  /** The step to redo, by its ID. */
  step?: string;
  message: string;
}

export interface ConnectorDefinition<
  Settings = unknown,
  Auth extends ConnectorAuth<Settings> = ConnectorAuth<Settings>,
> {
  /** Stable ID, for example `google`. Stored with every connection. */
  id: string;
  displayName: string;
  /** Kinds of data it connects, for the onboarding screens: the SDK's own, or those in `defines`. */
  kinds: KindId[];
  /** Kinds of data it introduces (`defineKind`), beyond the SDK's own (`standardKinds`). */
  defines?: Kind[];
  /**
   * How its provider's failed answers read as `ConnectorError`s, for
   * `RunContext.http`; what it leaves (null) reads as `defaultError` does.
   */
  mapError?: MapError;
  /**
   * Admin-provided settings, validated when the server is built from its
   * settings row. An object; mark secret fields with `secret()` (D109). The
   * admin's guide to them is the plugin's (`ConnectorPlugin.setupGuide`).
   */
  settings: z.ZodType<Settings>;
  auth: Auth;
  capabilities: Capability<Settings, z.ZodObject, z.ZodObject, RunContextOf<Settings, Auth>>[];
}

/**
 * Declares a connector; a typed identity function so definitions stay plain
 * data. It keeps the kind of `auth` it was given, OAuth unless said, and its
 * capabilities' runs get the context of that auth (`RunContextOf`).
 */
export function defineConnector<
  Settings,
  Auth extends ConnectorAuth<Settings> = OAuthConnectorAuth<Settings>,
>(definition: ConnectorDefinition<Settings, Auth>): ConnectorDefinition<Settings, Auth> {
  return definition;
}

/** The connector's OAuth flow; null for a device connector, which has none. */
export function oauthOf<Settings>(
  definition: ConnectorDefinition<Settings>,
): OAuthConnectorAuth<Settings> | null {
  return definition.auth.type === 'oauth2' ? definition.auth : null;
}

/** The connector's API key auth, for one whose accounts connect with a key; null otherwise. */
export function apiKeyOf<Settings>(
  definition: ConnectorDefinition<Settings>,
): ApiKeyConnectorAuth | null {
  return definition.auth.type === 'api_key' ? definition.auth : null;
}

/** The connector's device auth, for one whose accounts are the owner's devices; null otherwise. */
export function deviceOf<Settings>(
  definition: ConnectorDefinition<Settings>,
): DeviceConnectorAuth | null {
  return definition.auth.type === 'device' ? definition.auth : null;
}

/** Declares a capability with its input, output and context types inferred. */
export function defineCapability<
  Settings,
  Input extends z.ZodObject,
  Output extends z.ZodObject,
  Context extends RunContext<Settings> = RunContext<Settings>,
>(
  capability: Capability<Settings, Input, Output, Context>,
): Capability<Settings, Input, Output, Context> {
  return capability;
}

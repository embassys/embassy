/**
 * What code that builds a server gives `createEmbassy` and gets back: the
 * deploy secret, where the settings come from, the storage, the platform's
 * pieces, the deployment's security, scale and timing choices, what people
 * see (connectors, brand, clients, links, web app) and the hooks; and the
 * `Embassy` it answers requests with.
 */
import type { PushCredentials } from './push/index.ts';
import type { ClientMetadataFetch, ProviderSignIn, SignUpMethod } from '@embassys/auth';
import type { AnyConnectorPlugin, ConnectorPlugin, Fetch } from '@embassys/connector-sdk';
import type { Brand } from '@embassys/contracts';
import type {
  AppLinks,
  AuditSink,
  ConnectorFetch,
  CredentialBrokers,
  Decisions,
  Person,
  RootKey,
  ShouldThrottle,
  Signer,
} from '@embassys/core';
import type { BlobStore, Cache, RateLimitStore, Storage, SweepReport } from '@embassys/storage';
import type { WebApp } from '@embassys/web';
import type { Context, Hono } from 'hono';
import type { Clients } from './clients.ts';
import type { EmbassySettings } from './headless.ts';
import type { JevSettings } from './jev.ts';
import type { Log } from './log.ts';
import type { Observe } from './observe.ts';
import type { RequestContext } from './request-context.ts';
import type { UpdateLink } from './update-link.ts';
import type { PostWebhook } from './webhooks.ts';

/** Everything `createEmbassy` takes. Only `secret`, `storage` and `platform.fetchClientMetadata` are required. */
export interface EmbassyOptions {
  /**
   * The deploy secret (`EMBASSY_SECRET`): it wraps the data key and is the
   * setup code. At least 32 random characters.
   */
  secret: string;
  /** The deploy secret before a rotation (`EMBASSY_SECRET_PREVIOUS`); removed once the admin page says so. */
  previousSecret?: string | undefined;
  /**
   * Where the settings come from. `'stored'` (the default): the row the
   * admin edits in the app, after the setup page. An `EmbassySettings`: the
   * deployment's own, fixed (D66, "headless"): no setup or admin page, the
   * row is written from them at start, and the deployment changes them by
   * deploying. `settingsFromEnv(env)` reads them from `EMBASSY_*` variables.
   */
  settings?: EmbassySettings | 'stored' | undefined;
  /** Where the server keeps its state; see `@embassys/storage`. */
  storage: Storage;
  /** What the platform the server runs on provides. */
  platform: PlatformOptions;
  /** Keys, rate limits, credential brokers and the audit trail. */
  security?: SecurityOptions | undefined;
  /** What a deployment with many instances shares and watches. */
  scale?: ScaleOptions | undefined;
  /** How long calls wait and whether sends are retried at once. */
  timing?: TimingOptions | undefined;
  /** Which tools the MCP server keeps from which assistants (D251). */
  mcp?: McpOptions | undefined;
  /**
   * The connectors the server offers (D109), each a connector with its
   * settings, setup guide, variables and client API names; left out,
   * `defaultConnectors()` (Google and the owner's phone). Fixed settings
   * read from the environment must be read with the same list
   * (`settingsFromEnv(env, connectors)`).
   */
  connectors?: readonly (AnyConnectorPlugin | ConnectorPlugin)[] | undefined;
  /**
   * The deployment's brand (D89, D100, D113): its name and look in the web
   * app, on the server's own pages, on the MCP card and in the phone's
   * notification fallback. It wins field by field over fixed settings'
   * `brand`; left out, the server's name, drawn in the brand type. Embassys'
   * wordmark is drawn only for `wordmark: EMBASSYS_WORDMARK` from
   * `@embassys/design`.
   */
  brand?: Partial<Brand> | undefined;
  /**
   * The phone apps, their session header, the central the server joins and
   * the share-link token prefix (D112); each left out is today's value, so
   * Embassys' apps and central keep working. See `Clients`.
   */
  clients?: Clients | undefined;
  /**
   * The Apple and Google credentials the server pushes to the phone apps with,
   * straight from this server (D143): the deployment's apps' own, or
   * Embassys' for its apps. Left out, nothing is pushed; the apps still see
   * what waits when they open. Apple also needs `platform.http2Fetch`.
   * `embassyOptionsFromEnv` reads them from `EMBASSY_APNS_*` and `EMBASSY_FCM_*`.
   */
  push?: PushCredentials | undefined;
  /**
   * TypeSafe's Jev, Auto's judge for what no rule decides (D264), read from
   * `EMBASSY_JEV_API_KEY` by `embassyOptionsFromEnv`. Left out, Auto
   * approves only the low-risk reads and asks about the rest.
   */
  jev?: JevSettings | undefined;
  /**
   * The token a scheduler sends to `/jobs/run` (`Authorization: Bearer
   * <token>`, `EMBASSY_JOBS_TOKEN`), for a deployment whose scheduler calls
   * that URL. Left out, anyone may call it: it runs at most once a minute and
   * answers no counts (D30).
   */
  jobsToken?: string | undefined;
  /**
   * Where people are sent (D99), over the server's own pages
   * (`appLinks(publicUrl)` in `@embassys/core`): fixed links, or links made
   * for the server's address. The MCP server, sign-in, the handshake,
   * notifications and redirects all use them.
   */
  links?: Partial<AppLinks> | ((publicUrl: string) => Partial<AppLinks>) | undefined;
  /**
   * Where the admin page's Update now button goes while a newer release is
   * out (D179): the page that starts this deployment's update and what to do
   * there, such as a copy's Update Embassy workflow (`copyUpdate`). Left
   * out, the page only says how to update. `EMBASSY_UPDATE_URL` and
   * `EMBASSY_UPDATE_STEPS` set it from the environment.
   */
  update?: UpdateLink | undefined;
  /**
   * The web app at `/app` and its browser files under `/assets/app/`: a build
   * the deployment made with `buildWebApp`, wrapped by `webApp` (D69). Left
   * out, the server's own.
   */
  web?: WebApp | undefined;
  /** What the deployment's code adds to the server. */
  hooks?: EmbassyHooks | undefined;
  /** For Embassy's own tests only; not part of the API. */
  testing?: TestingOptions | undefined;
}

/** What the platform provides. Each adapter fills these in for its runtime. */
export interface PlatformOptions {
  /**
   * Fetches an assistant's client metadata document (CIMD); it must refuse
   * private addresses. `fetchClientMetadataResource` from
   * `@better-auth/cimd/node` on Node, `platformFetchClientMetadata()` where
   * the platform blocks private networks itself (Workers).
   */
  fetchClientMetadata: ClientMetadataFetch;
  /** Outbound HTTP to providers (Google) and central; the platform's global `fetch` when left out. */
  fetch?: Fetch | undefined;
  /**
   * A `fetch` that speaks HTTP/2, which Apple's push service requires
   * (`http2Fetch` from `@embassys/runtime-node` on Node). Left out, nothing is
   * pushed to Apple (Workers, whose `fetch` cannot), only to Google (D143).
   */
  http2Fetch?: Fetch | undefined;
  /**
   * Middleware around the calls connectors make to their providers (D68):
   * connecting, refreshing, naming the account, revoking and capability runs,
   * as `(request, next, connector)`. Central, other servers, email and
   * webhooks keep `fetch`.
   */
  connectorFetch?: ConnectorFetch | undefined;
  /**
   * The client's address as the platform in front of the server reports it,
   * read from the request, for the deployment's own routes (`hooks.routes`).
   * An address given with the request (`embassy.fetch(request, { clientIp })`)
   * comes first. Embassy limits nothing by address (D134).
   */
  clientIp?: ((request: Request) => string | null) | undefined;
  /**
   * A `fetch` that reaches only public addresses: it resolves each name,
   * refuses it if any address is not public (throwing `BlockedAddress`) and
   * connects to the address it checked, so a second lookup cannot lead
   * elsewhere (`publicFetch` from `@embassys/runtime-node`). Custom
   * connectors' calls and the documents their developers name go through it
   * (D243). Left out, `fetch`, refusing private address literals, with
   * names left to the platform's egress (Workers).
   */
  publicFetch?: Fetch | undefined;
  /**
   * Posts an MCP event to an assistant's webhook, reaching only a public
   * address (`postWebhook` in `@embassys/runtime-node`); without one, `fetch`,
   * refusing private address literals (D60).
   */
  postWebhook?: PostWebhook | undefined;
  /**
   * Where the server logs what went wrong (D97), as dotted event names with a
   * few fields that never hold a secret; the console when left out.
   */
  log?: Log | undefined;
}

/** What protects the server's data and its people. */
export interface SecurityOptions {
  /**
   * The key that protects the data key (D83), such as a cloud KMS; left out,
   * the one from the deploy secret (`secretRootKey`). Once a start has
   * sealed the data key with a deployment's root key, the server cannot
   * start without it.
   */
  rootKey?: RootKey | undefined;
  /**
   * External asymmetric signer (such as a cloud KMS) for the server's own
   * access/ID tokens (`tokens`) and federation calls (`federation`). Left out,
   * Embassy manages local `ES512` keys in Better Auth's `jwks` table and a
   * sealed Ed25519 key in settings.
   */
  signer?: Signer | undefined;
  /**
   * Signing algorithm requested from `signer` for OAuth access tokens (`'ES512'`
   * or `'ML-DSA-65'`). Defaults to `'ES512'`. When `'ML-DSA-65'`, OAuth access
   * tokens (`typ: "at+jwt"`, verified in-process by Embassy) are signed with
   * RFC 9964 `ML-DSA-65` while OIDC ID tokens stay `'ES512'` for compatibility
   * with `id_token_signing_alg_values_supported`. Ignored when `signer` is not
   * configured.
   */
  tokenAlg?: 'ES512' | 'ML-DSA-65' | undefined;
  /**
   * Signing algorithm requested from `signer` for federation calls (`'Ed25519'`,
   * `'ML-DSA-65'`, or `'auto'`). Defaults to `'Ed25519'`. With `'auto'`, Embassy
   * inspects central's published keys (`/.well-known/embassys-central`) and
   * this tenant's directory entry: it publishes an `ml-dsa-65` key once central
   * supports `ml-dsa-65`, and switches outbound signing to `ML-DSA-65` as soon
   * as central lists that key (or on initial registration), avoiding 401s during
   * cutover. Inbound verification always accepts both algorithms.
   */
  federationAlg?: 'auto' | 'Ed25519' | 'ML-DSA-65' | undefined;
  /**
   * Asked before a call is served, at the edge of `/mcp`, `/v1` and the
   * sign-in paths, each MCP tool call and event method, each `/v1` route and
   * each grant read (D61). A number refuses the call with `rate_limited`,
   * retry after that many seconds; null lets it through, as does a throttle
   * that throws. Without one, only wrong passwords and sign-in links are limited (D134).
   */
  throttle?: ShouldThrottle | undefined;
  /**
   * Credential brokers, by connector ID (D104): a connector with one is
   * connected, signed and revoked through it, and needs no settings here.
   */
  credentials?: CredentialBrokers | undefined;
  /** The audit trail beyond the storage's (D108). */
  audit?: AuditOptions | undefined;
  /**
   * Asked about each password someone chooses: at setup, accepting an
   * invite, signing up, changing it and resetting it (D191). Answer a message
   * to refuse it, shown to the person; null to accept it. Left out, any
   * password long enough is accepted. `breachedPasswordCheck(fetch)` from
   * `@embassys/auth` refuses those found in breaches.
   */
  checkPassword?: ((password: string) => Promise<string | null>) | undefined;
}

export interface AuditOptions {
  /**
   * Further sinks for every access event: each capability run and each
   * change to a permission, a read or a write (`AccessEvent` in
   * `@embassys/core`), told after the storage has it. A sink that fails is
   * logged and never fails the call.
   */
  sinks?: readonly AuditSink[] | undefined;
  /**
   * Refuse what the storage cannot record: a call whose access-log row
   * cannot be written is refused (`audit_unavailable`), and a change to a
   * permission whose audit event cannot be written is not made. Off by
   * default: the failure is logged and the call or change stands.
   */
  failClosed?: boolean | undefined;
}

/** For a deployment that runs many instances of one server (D61). */
export interface ScaleOptions {
  /**
   * A cache shared by every instance, for the settings row, sign-in sessions,
   * central's and other servers' keys and directory lookups. It must pass
   * `cacheContract`. Permissions, grants and tokens are never cached.
   */
  cache?: Cache | undefined;
  /**
   * Hears of what tells whether the server is healthy (D78): calls the
   * throttle refused, a failing throttle, requests that failed, each job run
   * and sends given up. Events never name a person, an address or a token.
   */
  observe?: Observe | undefined;
  /**
   * Wakes a call held open for an answer as soon as it is decided (D135),
   * such as over a pub/sub channel every instance hears: `announce(id)`
   * after a write that decides a request, a held read or write, or a phone's
   * answer, and `waitFor(id, { pollMs, deadline, signal })`, after which the
   * call reads the database again. Ids only, never data. Left out, a held
   * call checks after 1, 2 and 4 seconds, then every 5 (`pollingDecisions`).
   */
  decisions?: Decisions | undefined;
  /**
   * Who runs the scheduled job (D30): `'after-requests'` (the default), a
   * request runs it in the background when it last ran over five minutes
   * ago, beside the host's scheduler where there is one; `'external'`, only
   * the deployment's scheduler or worker (`runJobs`, `runWorker`).
   */
  jobs?: 'after-requests' | 'external' | undefined;
  /**
   * External object storage for staged attachment uploads (D271), such as S3.
   * Bytes are vault-sealed before storage. Left out, uploads are split into
   * vault-sealed chunks in the server's database.
   */
  blobs?: BlobStore | undefined;
  /**
   * Shared counter store for the default limiter and auth limits (such as Redis/Valkey).
   * Left out, counters are kept in the server's database (`storage.system.rateLimits`).
   */
  rateLimits?: RateLimitStore | undefined;
}

/** How long calls wait, for a platform that ends requests sooner, and how long guests are kept. */
export interface TimingOptions {
  /**
   * How long a tool call that asked another person waits for their answer
   * before returning `waiting`; 60 seconds by default.
   */
  requestWaitMs?: number | undefined;
  /**
   * How long a read from the owner's phone waits for it to answer before
   * returning `waiting` with a `request_id` that gets the answer later (D19).
   */
  deviceWaitMs?: number | undefined;
  /** Whether a failed send due again within 25 seconds is retried after the response; on unless false (D59). */
  quickRetries?: boolean | undefined;
  /**
   * How many days a guest (a person the `onUnknownEmail` hook added) is kept
   * once no request to them is open, while they have no sign-in of their own,
   * no connected account and no running permission; then the scheduled job
   * deletes the account (D129). 30 by default.
   */
  guestRetentionDays?: number | undefined;
}

/** What the MCP server offers which assistants. */
export interface McpOptions {
  /**
   * Tools not offered to one company's assistants, by the company's name as
   * the request page gives it (D142), such as `{ OpenAI: ['read_location'] }`
   * for a directory whose rules forbid a tool (D251). Left out, every
   * assistant gets every tool.
   */
  hiddenFrom?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** Seams for Embassy's own tests. */
export interface TestingOptions {
  /** How the server waits before a quick retry. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * What the deployment's code adds. Each hook is given what happened
 * (`input`) and what it may do on the server (`ctx`), and answers with a
 * promise.
 */
export interface EmbassyHooks {
  /**
   * An assistant asks someone by an email address that has no account on
   * this server, before the call is refused as `target_not_found`. Answer
   * the person to ask, such as one made with `ctx.people.add`; the call then
   * goes on as for anyone here. Answer null to refuse it. Left out, such
   * calls are refused.
   */
  onUnknownEmail?: ((input: UnknownEmail, ctx: HookContext) => Promise<Person | null>) | undefined;
  /**
   * Someone who signed in with the settings' OpenID Connect provider signs
   * out of the web app (D80). End the provider's session here, such as
   * through its API for this browser, or answer the https:// address of the
   * provider's own logout to send the browser to; either way it does not sign
   * the browser straight back in. Answer null to go to the sign-in page.
   * Left out, only this server's session ends.
   */
  onSignOut?: ((input: SignOut, ctx: HookContext) => Promise<string | null>) | undefined;
  /**
   * The provider's own sign-in, in place of OpenID Connect's token endpoint
   * and ID token (D81), for the provider the settings name: where the
   * browser goes, and the server-to-server exchange of the code for the
   * person, with the saved client ID and secret. The flow, the state, PKCE
   * and the rules for who gets in stay the same. Left out, the provider is
   * found from its discovery document and its ID token decides.
   */
  signIn?: ProviderSignIn | undefined;
  /**
   * Someone is about to get an account by signing in, without an invite
   * (D191): with a password or an email code, when anyone may join by email,
   * or with a provider whose sign-up is open. Answer a message to refuse it,
   * shown to the person (`sign_up_refused`); null lets it through. Left out,
   * everyone the settings let join does.
   */
  beforeSignUp?: ((input: SignUp, ctx: HookContext) => Promise<string | null>) | undefined;
  /**
   * Routes of the deployment's own, such as a landing page or the pages a
   * provider in front of a connector returns to (D87). They are mounted once,
   * ahead of the server's own routes, so a path they answer is theirs, and a
   * handler that calls `next()` hands the request on. Only `/health` and the
   * rate limits at the edge (`edge` on `/mcp` and `/v1`, `auth` on the
   * sign-in paths) come first. An error they throw answers 500 as the
   * server's own do.
   */
  routes?: ((app: Hono, ctx: RoutesContext) => void) | undefined;
}

/** What `onUnknownEmail` is told. */
export interface UnknownEmail {
  /** The address, trimmed and in lower case. */
  email: string;
  /** The person whose assistant asked. */
  asker: Person;
}

/** What `beforeSignUp` is told. */
export interface SignUp {
  /** The address, trimmed and in lower case. */
  email: string;
  /** How: a password (its address not yet confirmed), an email code, or a provider. */
  method: SignUpMethod;
  /** The request that signs up, for its headers; null when there is none. */
  request: Request | null;
}

/** What `onSignOut` is told. */
export interface SignOut {
  /** The tokens the provider gave at the person's last sign-in in the web app. */
  tokens: { idToken: string | null; accessToken: string | null };
  /** The page to come back to: the sign-in page, on this server. */
  returnTo: string;
  /** The sign-out request, for its cookies. */
  request: Request;
}

/** What `hooks.routes` is told about the server. */
export interface RoutesContext {
  /**
   * The server's address without a trailing slash, when its settings are
   * fixed (D66); null when the admin sets it in the app, where it can
   * change: read the request's origin then.
   */
  publicUrl: string | null;
  /** The client's address, as the platform reports it (`platform.clientIp`). */
  clientIp(c: Context): string | null;
}

/** What a hook may do on the server. */
export interface HookContext {
  people: {
    /**
     * Adds a person with this email address and no way to sign in yet, a
     * guest whom request emails sign in with a first sign-in link (D72);
     * the one who has it, if someone does, who stays as they are.
     */
    add(email: string, name?: string): Promise<Person>;
    /**
     * A link that signs this person in and opens `returnTo` (a page of the
     * app, `/app` by default), for an email the code sends them; null for
     * anyone but a guest `add` made, and once they have a sign-in of their
     * own. It works once, for a week (D72).
     */
    signInLink(person: Person, options?: { returnTo?: string }): Promise<string | null>;
  };
}

/** A server, built by `createEmbassy`. */
export interface Embassy {
  /**
   * Answers a request, given what the platform says about it: the client's
   * address, and a way to keep the instance running after the response,
   * which it is handed the server's `idle()`.
   */
  fetch(request: Request, context?: RequestContext): Promise<Response>;
  /** The server as a Hono app, for tests and for mounting it in another. */
  app: Hono;
  /**
   * The scheduled job (D30), for hosts whose scheduler calls code rather
   * than a URL. Clears what expired before `now`. It is safe to run from
   * several places at once, and says when something is next due (D61).
   */
  runJobs(now?: Date): Promise<JobsReport>;
  /**
   * Settles once work that runs beside requests (Better Auth's start-up
   * writes, notifications sent after a response) is done. Adapters wait for
   * it before closing a per-request database client.
   */
  idle(): Promise<void>;
  /**
   * Resolves once one row of the database was read, for `/ready` (D247);
   * rejects when it could not be. Left out (a server of another make),
   * `/ready` answers as `/started` does.
   */
  ready?(): Promise<void>;
}

/** What a job run did, and when a send is next retried or a request next lapses; null when nothing waits. */
export type JobsReport = SweepReport & {
  /** Guests deleted, nobody having needed them for `guestRetentionDays` (D129); 0 before setup. */
  guests: number;
  /** Stand-ins deleted, never having asked anything here (D133); 0 before setup. */
  standIns: number;
  /** Accounts signed up for with a password whose address was never confirmed, a day on (D191). */
  unconfirmed: number;
  /** Writes still running long after they were sent, now `unknown` (D244). */
  lapsedWrites: number;
  /** Unknown writes whose outcome their provider told (D244). */
  resolvedWrites: number;
  /** Access-log rows and audit events written from the outbox (D245). */
  auditRecorded: number;
  /** Rows still waiting in the outbox: more than none means the storage refused them (D245). */
  auditWaiting: number;
  nextDueAt: Date | null;
};

/**
 * Everything a server built for one settings row uses (D95), built once per
 * row by `buildServices` and handed to every route module: the settings, the
 * registry, connections, access, permissions, share links, people, auth,
 * mail, the federation, notifications and MCP events, and the watched
 * storage. The storage as the platform gave it (`rawStorage`) stays here:
 * routes see only the watched one, so every change they make is heard (D96).
 */
import { RelayPush, type PushChannel } from './push/index.ts';
import {
  CustomConnectorStore,
  customPage,
  loadCustom,
  publicOnly,
  type CustomCatalog,
} from './custom-connectors.ts';
import {
  createAuth,
  MOBILE_SESSION_SECONDS,
  STAND_IN_DOMAIN,
  type EmbassyAuth,
  type OidcOptions,
  type SocialOptions,
  type McpTokenVerifier,
  type EmailSignIn,
} from '@embassys/auth';
import type { Federation } from '@embassys/central';
import { ConnectorRegistry, type Fetch } from '@embassys/connector-sdk';
import {
  Access,
  Auto,
  AgentKeys,
  KeyChain,
  AccountLocks,
  AccessError,
  AccessEvents,
  appLinks,
  Connections,
  Devices,
  Keyring,
  onServer,
  Permissions,
  pollingDecisions,
  ShareLinks,
  type AppLinks,
  type AuditSink,
  type ConnectorFetch,
  type CredentialBrokers,
  type Decisions,
  type MayHold,
  type People,
  type RootKey,
  type ShouldThrottle,
  type Signer,
  throttled,
} from '@embassys/core';
import type { ClientMetadataFetch } from '@embassys/auth';
import type { Mail, MailSender } from '@embassys/mail';
import { EmbassyMcp } from '@embassys/mcp';
import {
  parseId,
  type BlobStore,
  type Cache,
  type Id,
  type RateLimitStore,
  type Storage,
} from '@embassys/storage';
import type { WebApp } from '@embassys/web';
import type { Context, Hono } from 'hono';
import type { Brand } from '@embassys/contracts';
import { accessListing } from './access-listing.ts';
import { ApiError } from './api.ts';
import { askerOf } from './asker.ts';
import { resolveBrand } from './brand.ts';
import { envoyTemplate } from './catalog.ts';
import { presentationOf } from './plugin-catalog.ts';
import type { ClientContract } from './client-contract.ts';
import type { ResolvedClients } from './clients.ts';
import { registerConnectors, type ConnectorPlugins } from './connectors.ts';
import { productViews } from './connections-api.ts';
import { forwarder, REMOTE_CLIENT, type CrossServerDeps } from './cross-server.ts';
import { askCentral, federationFor, register, type FederationEntry } from './directory.ts';
import { defaultLimiter } from './default-limiter.ts';
import { replaceEarlier } from './credentials.ts';
import { decidedId, DomainEvents, newsSink, watchStorage, type Emit } from './events.ts';
import type { Deployment } from './headless.ts';
import { LIMITS, type Limits } from './limits.ts';
import { messageOf, type Log } from './log.ts';
import { chooseMailSender } from './mail.ts';
import { jevJudge } from './jev.ts';
import { McpEvents } from './mcp-events.ts';
import { Questions } from './questions.ts';
import { Notifier } from './notifications.ts';
import { observedThrottle, type Observe } from './observe.ts';
import { liveOff } from './paused.ts';
import { people as peopleOn, reservedIn } from './people.ts';
import { Blocks } from './blocks.ts';
import { Reports } from './reports.ts';
import { sharedFields } from './permission-api.ts';
import type { Env } from './principal.ts';
import { peerPins } from './peer-pins.ts';
import { PushDevices } from './push-devices.ts';
import type { EmbassyRuntime } from './runtime.ts';
import type { LoadedSettings, Settings, ServerSettings } from './settings.ts';
import { findOidc, findSocial, inviteTaker } from './sign-in.ts';
import { Guests } from './guests.ts';
import type { EmbassyHooks, EmbassyOptions, HookContext } from './embassy.ts';
import { SOFTWARE_VERSION } from './version.ts';
import { fetchWebhook, type PostWebhook } from './webhooks.ts';

/** `createEmbassy`'s options as the server reads them, with the defaults filled in. */
export interface Ports {
  storage: Storage;
  fetch: Fetch;
  fetchClientMetadata: ClientMetadataFetch;
  connectorFetch: ConnectorFetch | undefined;
  clientIp: ((request: Request) => string | null) | undefined;
  postWebhook: PostWebhook | undefined;
  /** Reaches only public addresses, checked when resolved (D243); left out, `fetch`. */
  publicFetch: Fetch | undefined;
  /** Apple and Google, straight from this server (D143); null with no credentials. */
  push: PushChannel | null;
  rootKey: RootKey | undefined;
  signer: Signer | undefined;
  federationAlg: 'auto' | 'Ed25519' | 'ML-DSA-65' | undefined;
  /** The deployment's throttle, observed (`observedThrottle`). */
  shouldThrottle: ShouldThrottle | undefined;
  credentials: CredentialBrokers | undefined;
  auditSinks: readonly AuditSink[];
  auditFailClosed: boolean;
  cache: Cache | undefined;
  /** External blob store for staged attachment uploads (D271); left out, stored as DB chunks. */
  blobs: BlobStore | undefined;
  /** Shared rate-limit store (such as Redis); left out, uses `storage.system.rateLimits`. */
  rateLimits: RateLimitStore | undefined;
  /** What wakes held calls (D135); left out, they poll. */
  decisions: Decisions | undefined;
  jobsAfterRequests: boolean;
  requestWaitMs: number | undefined;
  deviceWaitMs: number | undefined;
  /** How long a guest nobody needs is kept, in days (D129). */
  guestRetentionDays: number;
  quickRetries: boolean;
  sleep: ((ms: number) => Promise<void>) | undefined;
}

/** What the server has before any settings row: built once, in `createEmbassy`. */
export interface EmbassyBase {
  /** The options as the deployment gave them. */
  options: EmbassyOptions;
  ports: Ports;
  hooks: EmbassyHooks;
  log: Log;
  observe: Observe;
  keyring: Keyring;
  settings: Settings;
  /** The connectors the server offers (D109). */
  plugins: ConnectorPlugins;
  /** The client API's names for them (D109). */
  contract: ClientContract;
  /** The deployment's fixed settings, when it gave them (D66, headless). */
  headless: Deployment | undefined;
  web: WebApp;
  runtime: EmbassyRuntime;
  /** The client's address: what the request's platform said, else the `clientIp` port's reading. */
  clientIp: (c: Context) => string | null;
  /** The phone apps, their session header, central and the link token prefix, defaults filled in (D112). */
  clients: ResolvedClients;
  /** Embassy's own limits: wrong passwords per account, sign-in links per address (D134). */
  limits: Limits;
  /** Runs one-time startup backfills once per server instance rather than on every settings rebuild. */
  bootstrapped: { done: boolean };
}

export interface Services extends EmbassyBase {
  /** The settings row this server was built for. */
  loaded: LoadedSettings;
  value: ServerSettings;
  publicUrl: string;
  /** Where the app's pages are, for the MCP server, sign-in, the handshake and redirects alike (D99). */
  links: AppLinks;
  /** The brand people see (D113): the deployment's, else the server's name. */
  brand: Brand;
  /** Whether the deployment named the brand, so the web app is sent it (D100). */
  brandNamed: boolean;
  /** A link of `links` as a path when it is on this server, for a redirect. */
  path: (link: string) => string;
  /** The storage, with every change that makes news heard (`watchStorage`). */
  storage: Storage;
  registry: ConnectorRegistry;
  /** The deployment's limiter, else the default one for these settings (D136), observed. */
  shouldThrottle: ShouldThrottle | undefined;
  /** The services that are off, by the client API's slug: the settings' and the paused ones, kept current. */
  off: ReadonlySet<string>;
  /** Reads the paused services again when due; run before each request. */
  refreshOff: () => Promise<void>;
  /** The client API's slug for one kind of data on a connector. */
  slugOf: (connector: string, kind: string) => string;
  connections: Connections;
  devices: Devices;
  access: Access;
  permissions: Permissions;
  shareLinks: ShareLinks;
  people: People;
  hookContext: HookContext;
  auth: EmbassyAuth;
  mcpAuth: McpTokenVerifier;
  /** The admin's OpenID Connect provider, when it answered as the server was built. */
  oidc: OidcOptions | undefined;
  /** Google and Apple as the server signs in with them (D190); Apple only when its key signed. */
  social: SocialOptions;
  /** When to build the server again: a provider did not answer, or Apple's secret is due. */
  retryAt: number | undefined;
  mail: MailSender | null;
  federation: Federation | null;
  /** Key IDs currently published in this server's federation handshake. */
  federationKids: readonly string[];
  /** A `Federation` for a settings entry, at this or another address. */
  federationFor: (entry: FederationEntry, address?: string) => Promise<Federation>;
  crossServer: CrossServerDeps;
  mcp: EmbassyMcp;
  notifier: Notifier;
  events: McpEvents;
  /** Questions agents ask other people's agents, and the user's own (D259). */
  questions: Questions;
  /** Guests' own emails, their links that work without signing in, and their deletion (D129). */
  guests: Guests;
  /** Who people blocked, and what a block ends (D144). */
  blocks: Blocks;
  /** Reports to Embassys, through central (D144). */
  reports: Reports;
  pushDevices: PushDevices;
  /** People's roots and devices (D198). */
  keyChain: KeyChain;
  accountLocks: AccountLocks;
  /** Assistants' names, looked up once per answer. */
  assistantNames: () => (clientId: string) => Promise<string>;
  /** Whether this person may connect an account of this connector: a custom one not approved, only its developer (D208). */
  mayConnect: (userId: Id<'user'>, connectorId: string) => boolean;
  /** The custom connectors this build serves, and who may use each (D208). */
  custom: CustomCatalog;
  /** Where custom connectors and their versions are kept. */
  customStore: CustomConnectorStore;
}

/** Asked to join a federation on a server whose deployment names no central (D112). */
export class NoCentral extends Error {
  constructor() {
    super('This server has no central to join: its deployment names none.');
  }
}

/** The server's pages at `publicUrl`, with the deployment's own links over them (D99). */
/** The setting that says the tool settings were carried over (D263). */
const TOOLS_CARRIED_KEY = 'tools-carried-at';
/** The setting that says the reads on accounts connected before D289 were kept Allowed. */
const READS_KEPT_KEY = 'reads-kept-at';

export function linksFor(publicUrl: string, given: EmbassyOptions['links']): AppLinks {
  const own = typeof given === 'function' ? given(publicUrl) : given;
  return { ...appLinks(publicUrl), ...own };
}

/** A group of routes, registered on the server's app with what it uses. */
export type RouteModule = (app: Hono<Env>, s: Services) => void;

export async function buildServices(
  loaded: LoadedSettings,
  base: EmbassyBase & { rawStorage: Storage },
): Promise<Services> {
  const { rawStorage, ...shared } = base;
  const { ports, keyring, options, hooks, log, observe, plugins } = shared;
  // The client API's names, with this build's custom connectors once they are loaded (D208).
  let contract = shared.contract;
  const value = loaded.settings;
  const { publicUrl } = value;
  // Where the app's pages are, for the MCP server, sign-in and the handshake
  // alike (D99), with the deployment's own over the server's.
  const links = linksFor(publicUrl, options.links);
  const { brand, named: brandNamed } = resolveBrand(
    options.brand,
    shared.headless?.brand,
    value.serverName,
  );
  const { clients } = shared;
  const registry = new ConnectorRegistry();

  // Push to the phone apps (D59): each change that makes news is seen as the
  // stores make it, recorded, and sent straight to Apple and Google after the response (D143).
  // MCP events (D60): an assistant's webhooks hear of the same changes.
  // A stand-in's username is the asker's address there, `ann@acme` (D50).
  const serverOf = async (id: Id<'user'>) => {
    const found = await people.get(id);
    return found?.email.endsWith(`@${STAND_IN_DOMAIN}`)
      ? (found.username?.split('@')[1] ?? null)
      : null;
  };
  // The deployment's limiter, else the default one with these settings' numbers (D136).
  const shouldThrottle =
    ports.shouldThrottle ??
    observedThrottle(
      defaultLimiter({
        limits: value.limits,
        store: ports.rateLimits ?? rawStorage.system.rateLimits,
        hash: (text) => keyring.hashAddress(text),
        isSelf: async (userId, target) => {
          const found = await people.get(userId);
          return (
            !!found && [found.email, found.username].some((name) => name?.toLowerCase() === target)
          );
        },
      }),
      observe,
    );
  // A call held open for an answer asks the limiter first (D135).
  const mayHold: MayHold = async ({ userId, clientId }) =>
    !shouldThrottle ||
    (await throttled(shouldThrottle, {
      kind: 'wait',
      userId,
      clientId,
      server: await serverOf(userId),
    })) === null;
  const decisions = ports.decisions;
  const events = new McpEvents({
    gaveUp: () => observe({ kind: 'gave_up', what: 'mcp_event' }),
    storage: rawStorage,
    vault: keyring.vault,
    log,
    post: ports.postWebhook ?? fetchWebhook(ports.fetch),
    shouldThrottle,
    exists: async (id) => (await people.get(id)) !== null,
    follows: (caller, run) => permissions.follows(caller, run),
    // Questions between agents (D259), only while the setting is on (D260).
    questions: value.agentQuestions,
    later: (task) => notifier.later(task),
    soon: (at) => notifier.retrySoon(at),
  });
  // Other servers' keys as first seen (D205).
  const pins = peerPins(rawStorage.system.peerKeys, log);
  const federationAt = async (
    entry: FederationEntry,
    address = publicUrl,
    onTransitional?: () => void,
  ) => {
    // A deployment with no central has no federation (D112).
    if (!clients.central) throw new NoCentral();
    return federationFor(entry, {
      serverName: value.serverName,
      publicUrl: address,
      centralUrl: clients.central.url,
      links: address === publicUrl ? links : linksFor(address, options.links),
      nonces: rawStorage.system.nonces,
      fetch: ports.fetch,
      cache: ports.cache,
      pins,
      signer: ports.signer,
      federationAlg: ports.federationAlg,
      onTransitional,
    });
  };
  let federationTransitional = false;
  const federation =
    value.federation && clients.central
      ? await federationAt(value.federation, publicUrl, () => {
          federationTransitional = true;
        })
      : null;
  const federationKids = federation ? (await federation.handshake()).keys.map((k) => k.kid) : [];
  // Push goes through central's relay, which alone holds Embassys' Apple and
  // Google keys, unless the deployment gave keys of its own (D145, D143).
  const pushChannel: PushChannel | null =
    ports.push ?? (federation ? new RelayPush(federation) : null);
  const notifier = new Notifier({
    gaveUp: () => observe({ kind: 'gave_up', what: 'push' }),
    shouldThrottle,
    perAsker: {
      emails: value.limits.requestEmailsPerAskerPerHour,
      pushes: value.limits.pushesPerAskerPerHour,
    },
    storage: rawStorage,
    events,
    log,
    channel: pushChannel,
    tenant: value.federation?.name ?? null,
    brandName: brand.name,
    nameOf: async (id) => {
      const found = await people.get(id);
      return found ? found.name || found.username || found.email : null;
    },
    clientName: (clientId) => auth.accounts.clientName(clientId),
    askerOf: async (id) => {
      const account = await auth.accounts.find(id);
      return account ? askerOf(account) : null;
    },
    templateOf: (capability, input) => contract.namesIn(capability, null, input).templateRef,
    kindOf: (capability) => {
      try {
        return access.capability(capability).kind;
      } catch {
        return null;
      }
    },
    productsOf: async (connection) =>
      (await productViews({ connections, registry, contract }, connection.ownerId))
        .filter((v) => v.connection.id === connection.id && v.product.status === 'connected')
        .map((v) => ({ id: v.id, kind: v.product.kind, name: connection.label || v.name })),
    sessionMs: MOBILE_SESSION_SECONDS * 1000,
    mail: () => mail,
    emailOf: async (id) => {
      const found = await people.get(id);
      // A stand-in for someone on another server has no inbox here (D50).
      return found?.email && !found.email.endsWith(`@${STAND_IN_DOMAIN}`) ? found.email : null;
    },
    serverOf,
    // A guest a hook added, with no sign-in of their own yet, gets a link
    // that signs them in to the request (D72); everyone else the page.
    signsIn: (userId) => auth.sessions.hasSignIn(userId),
    requestUrl: async (id, userId) => {
      const link = links.request(id);
      const page = onServer(link, publicUrl);
      // A sign-in link only for a page on this server: it signs in here.
      return (page !== link && (await auth.sessions.firstSignInLink(userId, page))) || link;
    },
    // A guest's own email, with links to decline and to stop such emails (D129).
    guestMail: (note) => guests.mail(note),
    settingsUrl: () => `${links.admin()}/server`,
    quickRetries: ports.quickRetries,
    ...(ports.sleep ? { sleep: ports.sleep } : {}),
  });
  // What changed, heard after the response: MCP events first, then the phones (D96).
  const changes = new DomainEvents((task) => notifier.later(task));
  changes.on((event) => events.handle(event));
  changes.on((event) => notifier.handle(event));
  // A decision wakes the calls held on it at once, not after the response (D135).
  const emit: Emit = (event) => {
    const id = decidedId(event);
    if (id && decisions?.announce)
      decisions.announce(id).catch((failure: unknown) => {
        log.warn('decision.announce_failed', { message: messageOf(failure) });
      });
    changes.emit(event);
  };
  const storage = watchStorage(rawStorage, emit);

  // Off by the settings (the admin, or a headless deployment), or paused by an
  // operator while the server runs (D77); the set is kept current.
  const paused = liveOff(rawStorage.system.settings, value.servicesOff, log);
  const off = paused.off;
  const slugOf = (connector: string, kind: string) => contract.slugOf(connector, kind);
  // Every connector, set up or not: before the admin saves Google's client,
  // assistants still see its tools and get not_connected, except the
  // calendar's, which a phone's calendar also serves (D109).
  registerConnectors(registry, plugins, value.connectors, ports.credentials, log);
  // The custom connectors this build serves, by the switch (D208).
  const customStore = new CustomConnectorStore(rawStorage.system.settings, keyring.vault);
  const custom = await loadCustom({
    mode: value.customConnectors,
    store: customStore,
    registry,
    log,
  });
  // Their requests are named like any plugin's, so the apps can draw and approve them.
  contract = contract.withUnlisted([...custom.served.values()].map((s) => s.compiled.definition));
  // A custom connector's calls reach only public addresses, before the deployment's middleware;
  // with none served, every call goes as it did.
  const connectorFetch: ConnectorFetch | undefined = !custom.served.size
    ? ports.connectorFetch
    : (request, next, connector) => {
        const pass = (checked: Request, to: Fetch) =>
          ports.connectorFetch ? ports.connectorFetch(checked, to, connector) : to(checked);
        if (!custom.isCustom(connector)) return pass(request, next);
        // Each name resolved and checked where the platform can (D243).
        const to = ports.publicFetch ?? next;
        return publicOnly((input, init) => pass(new Request(input, init), to))(request);
      };
  const agentKeys = new AgentKeys({ store: storage.system.agentKeys, vault: keyring.vault });
  const accountLocks = new AccountLocks({
    keys: storage.system.keys,
    agentKeyStore: storage.system.agentKeys,
    agentKeys,
    permissions: storage.system.permissions,
    connections: storage.system.connections,
    vault: keyring.vault,
  });
  const connections = new Connections({
    store: storage.system.connections,
    registry,
    vault: keyring.vault,
    publicUrl,
    fetch: ports.fetch,
    connectorFetch,
    credentials: ports.credentials,
    off: (connector, kind) => off.has(slugOf(connector, kind)),
    locks: accountLocks,
  });
  // An ask wakes the phone that answers with a silent push (D59); the app also checks when it opens.
  const devices = new Devices({
    store: storage.system.deviceAsks,
    waitMs: ports.deviceWaitMs,
    ...(decisions ? { decisions } : {}),
    mayHold,
  });
  const templateOf = (capability: string, input: unknown) =>
    contract.namesIn(capability, null, input as Record<string, unknown> | undefined).templateRef;
  // Every run and change, as one stream (D108): the storage writes the access
  // log and the audit trail, decisions about permissions make news, and the
  // deployment's own sinks hear the rest.
  const accessEvents = new AccessEvents({
    accessLog: storage.system.accessLog,
    audit: storage.system.audit,
    // What the two could not take waits here for the job (D245).
    outbox: storage.system.eventOutbox,
    sinks: [newsSink(emit), ...ports.auditSinks],
    // A row the storage did not take is also a metric, for the deployment's alarm (D245).
    log: {
      error: (event, fields) => {
        if (event === 'audit.not_recorded')
          observe({ kind: 'audit_not_recorded', deferred: fields?.deferred === true });
        log.error(event, fields);
      },
    },
    failClosed: ports.auditFailClosed,
    templateOf,
  });
  const access = new Access({
    events: accessEvents,
    registry,
    connections,
    devices,
    executions: storage.system.executions,
    // Seals page cursors with the server's key, so they open on every instance.
    vault: keyring.vault,
    fetch: ports.fetch,
    connectorFetch,
    templateOf,
    // `fields_returned`: the parts the permission shares when it is used.
    fieldsOf: (capability, input, terms) =>
      sharedFields(
        contract.namesIn(capability, null, input as Record<string, unknown> | undefined),
        terms,
      ),
    off: (connector, kind) => {
      const slug = slugOf(connector, kind);
      return off.has(slug) ? slug : null;
    },
    shouldThrottle,
  });
  let mail: MailSender | null = null;
  try {
    mail = chooseMailSender(value, {
      serverName: value.serverName,
      federation,
      fetch: ports.fetch,
    });
  } catch (failure) {
    // Stored settings a provider no longer accepts: the admin page says nobody sends.
    log.error('mail.not_set_up', { message: messageOf(failure) });
  }
  // A sign-in link by email, when the admin offers them and someone sends
  // email: only to an account that exists, and at most a few in 15 minutes to
  // one address, so the page can't fill anyone's inbox.
  async function sendSignInLink(email: string, url: string) {
    if (!mail) return;
    const address = email.trim().toLowerCase();
    if (address.endsWith(`@${STAND_IN_DOMAIN}`) || !(await auth.accounts.byEmail(address))) return;
    if ((await shared.limits.add('sign-in-link', address)) > LIMITS['sign-in-link'].max) return;
    try {
      await mail.send({ kind: 'magic-link', to: address, url });
    } catch (failure) {
      log.error('sign_in_link.not_sent', { message: messageOf(failure) });
    }
  }
  // Codes by email and the note to someone who signed up again (D191): to
  // any address the pages ask for, at most a few in 15 minutes to one, and
  // only when the deployment's limiter lets them through, so the pages can't
  // fill anyone's inbox. The pages answer the same either way.
  async function maySendSignInEmail(address: string) {
    if (address.endsWith(`@${STAND_IN_DOMAIN}`)) return false;
    const hashed = await keyring.hashAddress(`sign-in-email:${address}`);
    if ((await shared.limits.add('sign-in-code', hashed)) > LIMITS['sign-in-code'].max)
      return false;
    return (await throttled(shouldThrottle, { kind: 'sign-in-email', address: hashed })) === null;
  }
  async function sendSignInEmail(to: string, build: (address: string) => Mail) {
    const address = to.trim().toLowerCase();
    if (!mail || !(await maySendSignInEmail(address))) return;
    try {
      await mail.send(build(address));
    } catch (failure) {
      log.error('sign_in_email.not_sent', { message: messageOf(failure) });
    }
  }
  const email: EmailSignIn | undefined =
    mail && (value.emailCodes || value.emailSignUp === 'open')
      ? {
          codes: value.emailCodes,
          signUp: value.emailSignUp === 'open',
          sendCode: (to, code, purpose) =>
            sendSignInEmail(to, (address) => ({
              kind: 'sign-in-code',
              to: address,
              url: links.login(),
              code,
              purpose,
            })),
          sendAlreadyJoined: (to) =>
            sendSignInEmail(to, (address) => ({
              kind: 'existing-account',
              to: address,
              url: links.login(),
            })),
        }
      : undefined;
  const beforeSignUp = hooks.beforeSignUp;
  // The admin's OpenID Connect provider (D62), found from its discovery
  // document, or signed in with the deployment's own exchange (D81).
  const { oidc, retryAt: oidcRetryAt } = await findOidc(value.oidc, {
    fetch: ports.fetch,
    storage,
    log,
    ...(hooks.signIn ? { signIn: hooks.signIn } : {}),
  });
  // Google and Apple (D190); Apple's signed client secret is renewed by building again.
  const { social, renewAt } = await findSocial(value.social, log);
  const federationRetryAt = federationTransitional ? Date.now() + 60_000 : undefined;
  const retryTimes = [oidcRetryAt, renewAt, federationRetryAt].filter(
    (t): t is number => t !== undefined,
  );
  const retryAt = retryTimes.length > 0 ? Math.min(...retryTimes) : undefined;
  const isReserved = reservedIn(storage);
  // Each assistant's key pair, carried in its own tokens (D198).
  const auth = createAuth({
    publicUrl,
    secret: keyring.authSecret,
    storage,
    oidc,
    social,
    // Apple's keys, tokens and revocation, for the apps' own button (D250).
    appleFetch: ports.fetch,
    takeInvite: inviteTaker(storage),
    passwordSignIn: value.passwordSignIn,
    email,
    beforeSignUp: beforeSignUp
      ? (input) => beforeSignUp({ ...input, request: input.request ?? null }, hookContext)
      : undefined,
    checkPassword: options.security?.checkPassword,
    tokenSigner: ports.signer
      ? {
          keys: (opts) => ports.signer!.keys('tokens', opts),
          current: (alg) => ports.signer!.current('tokens', alg),
        }
      : undefined,
    tokenAlg: options.security?.tokenAlg,
    // The owner approves each new person on central's portal (D146).
    holdNewAccounts: value.federation?.signupApproval === 'manual',
    isReserved,
    fetchClientMetadata: ports.fetchClientMetadata,
    assistants: value.assistants,
    sendSignInLink: value.signInLinks && mail ? sendSignInLink : undefined,
    cache: ports.cache,
    pages: links,
    // A disconnected assistant asks for consent again, even if allowed before
    // (D125), and so does each sign-in of a person whose accounts are locked,
    // whose device unlocks the accounts for it on the page (D201).
    askAgain: async (userId, clientId) =>
      Boolean((await storage.system.assistantCredentials.get(userId, clientId))?.revokedAt) ||
      (await accountLocks.lockedRoot(userId)) !== null,
    // A new registration of an agent the person let in before takes the
    // earlier one's place: its settings, and the earlier one stops (D239).
    assistantAllowed: (userId, clientId, first) =>
      replaceEarlier(auth, storage, userId, clientId, first),
    agentKey: async (owner, previous, code) => {
      const sealed = await agentKeys.issue(owner, previous);
      // A sign-in a device unlocked gets the accounts it was handed (D201).
      if (code) {
        const opened = await agentKeys.open(sealed, owner);
        if (opened) await accountLocks.receive(owner, code, opened);
      }
      return sealed;
    },
    // A changed or reset password signs every assistant out (D227): Better
    // Auth deleted their refresh tokens, and their access tokens from before
    // are refused here. They stay allowed and sign in again; their keys go
    // with the sweep, once no token carries them (D203).
    passwordChanged: async (userId, clientIds, at) => {
      for (const clientId of clientIds)
        await storage.system.assistantCredentials.cutOff(userId, clientId, at);
    },
  });
  const mcpAuth = auth.mcpVerifier(publicUrl, {
    cutoff: (userId, clientId) => storage.system.assistantCredentials.get(userId, clientId),
    // A deleted account's assistants are refused at once, as are
    // those of one waiting for the owner's approval or declined (D146).
    exists: async (userId) => {
      const account = await auth.accounts.find(userId);
      return account !== null && account.approval === null;
    },
  });
  if (!shared.bootstrapped.done) await auth.accounts.backfillUsernames();
  const { people, hookContext } = peopleOn(auth, storage, {
    federation: value.federation?.name ?? null,
    hooks,
    blocked: (email, askerId) => guests.blocked(email, askerId),
    blockedBetween: (askerId, target) => blocks.between(askerId, target),
  });

  // Share links: one fixed read by whoever holds the token, and saved links.
  const shareLinks = new ShareLinks({
    tokenPrefix: clients.linkTokenPrefix,
    store: storage.system.shareLinks,
    access,
    connections,
    people,
    publicUrl,
    // Its owner is shown each use as it happens (D148), after the response.
    used: (link, readerId) => notifier.later(() => notifier.linkUsed(link, readerId)),
  });
  // Auto (D264): the server approves own agents' low-risk email and calendar
  // calls while the setting is on, asking Jev what no rule decides when the deployment has a key.
  const judge = options.jev ? jevJudge(options.jev, ports.fetch) : null;
  const auto = new Auto({
    access,
    connections: storage.system.connections,
    permissions: storage.system.permissions,
    log: storage.system.accessLog,
    enabled: async () => value.autoApproval,
    judge: () => judge,
  });
  const permissions = new Permissions({
    store: storage.system.permissions,
    // A permission's change and its audit event commit together.
    atomic: storage,
    actions: storage.system.actions,
    executions: storage.system.executions,
    uploads: storage.system.attachmentUploads,
    ...(ports.blobs ? { blobs: ports.blobs } : {}),
    vault: keyring.vault,
    access,
    connections,
    people,
    devices,
    keys: storage.system.keys,
    links: shareLinks,
    waitMs: ports.requestWaitMs,
    ...(decisions ? { decisions } : {}),
    mayHold,
    // Disconnected assistants are refused on every path, not only by their tokens.
    assistantActive: async (userId, clientId) =>
      !(await storage.system.assistantCredentials.get(userId, clientId))?.revokedAt,
    writeReviewMinutes: value.writeReviewMinutes,
    auto,
  });
  // What was set on each permission before D187 becomes the setting per
  // account or per person and kind of data, once; until it is, nothing would apply it.
  if (!shared.bootstrapped.done) {
    await permissions.carryLimits();
    shared.bootstrapped.done = true;
  }
  // Then those, the D150 switch and own permissions a person ended become
  // tool settings (D263), once: a later start would bring back a setting
  // the person has since put back to its default.
  if (!(await rawStorage.system.settings.get(TOOLS_CARRIED_KEY))) {
    await permissions.carryTools();
    await rawStorage.system.settings.create(TOOLS_CARRIED_KEY, new Date().toISOString());
  }
  // Every tool now asks until the person allows it (D289); the reads on the
  // accounts already connected stay Allowed, as they were, once.
  if (!(await rawStorage.system.settings.get(READS_KEPT_KEY))) {
    await permissions.keepReads((await rawStorage.accounts.list()).map((person) => person.id));
    await rawStorage.system.settings.create(READS_KEPT_KEY, new Date().toISOString());
  }
  const guests = new Guests({
    storage,
    keyring,
    auth,
    connections,
    permissions: () => permissions,
    publicUrl,
    clients,
    retentionDays: ports.guestRetentionDays,
    log,
    later: (task) => notifier.later(task),
    lapsed: async (id) => {
      await notifier.settle(id);
      await events.changed(id, id);
    },
  });
  // Blocking people and servers, and reporting them to Embassys (D144).
  const blocks = new Blocks({
    storage,
    auth,
    permissions: () => permissions,
    name: () => value.federation?.name ?? null,
    later: (task) => notifier.later(task),
    lapsed: async (id) => {
      await notifier.settle(id);
      await events.changed(id, id);
    },
  });
  const reports = new Reports({
    federation,
    name: value.federation?.name ?? null,
    keyring,
    log,
  });
  const crossServer: CrossServerDeps = {
    federation,
    name: value.federation?.name ?? null,
    acceptsExternal: value.federation?.acceptsExternal ?? false,
    auth,
    storage,
    blockedOut: (callerId, address) => blocks.outgoing(callerId, address),
    agentKeys,
  };
  // Questions between agents (D259): approved by the owner, sent to their agents' webhooks.
  const questions = new Questions({
    storage,
    auth,
    vault: keyring.vault,
    people,
    events,
    emit,
    links,
    digest: (text) => keyring.hashAddress(text),
    standIn: (person) => person.email.endsWith(`@${STAND_IN_DOMAIN}`),
    waitMs: ports.requestWaitMs ?? 60_000,
    decisions: decisions ?? pollingDecisions,
    mayHold,
  });
  const mcp = new EmbassyMcp({
    registry,
    // Custom actions (D208): found and run through find_actions, unless official.
    ...(custom.mode === 'off'
      ? {}
      : {
          actions: {
            hidden: custom.hiddenTools(),
            ownOnly: custom.customCapabilities(),
            findable: (userId: string) =>
              custom.findable(userId).flatMap((served) =>
                served.compiled.capabilities.map((capability) => ({
                  capability,
                  connector: { id: served.entry.id, title: served.entry.title },
                  tier:
                    served.entry.tier !== 'private'
                      ? ('approved' as const)
                      : custom.tests(userId, served.entry.id)
                        ? ('testing' as const)
                        : ('private' as const),
                  version: served.version,
                })),
              ),
            connected: async (userId: string) =>
              new Set(
                (await connections.list(userId as Id<'user'>))
                  .filter((c) => c.status === 'active')
                  .map((c) => c.connector),
              ),
            connectUrl: (connectorId: string) => customPage(publicUrl, connectorId),
          },
        }),
    permissions,
    events,
    // The question tools only while questions are on (D260).
    ...(value.agentQuestions ? { questions } : {}),
    // Agents are asked for a reason on each call only while Auto is on (D264).
    auto: value.autoApproval,
    shouldThrottle,
    ...(decisions ? { decisions } : {}),
    mayHold,
    publicUrl,
    links,
    brand,
    version: SOFTWARE_VERSION,
    viewKind: (capabilityId) => {
      const [ref] = contract.templateRefs(capabilityId);
      return ref ? envoyTemplate(ref)?.operation : undefined;
    },
    // A capability a plugin added is drawn from its catalog entry (D154).
    presentation: (capabilityId, connectors) => presentationOf(contract, capabilityId, connectors),
    // Tools the deployment keeps from one company's assistants (D251).
    ...(options.mcp?.hiddenFrom ? { hiddenFrom: options.mcp.hiddenFrom } : {}),
    // A person on another server: their server decides.
    remote: forwarder(crossServer),
    // The access list, as `GET /v1/access` answers it, for this assistant.
    listAccess: async (caller, query) => {
      try {
        return await accessListing(services, caller.userId, caller.clientId, query);
      } catch (error) {
        // A refused cursor, in the client API's words, as the tools answer one.
        if (error instanceof ApiError && error.reason === 'cursor_invalid')
          throw new AccessError('cursor_invalid', error.message);
        if (error instanceof ApiError && error.reason === 'cursor_mismatch')
          throw new AccessError('cursor_mismatch:query', error.message);
        throw error;
      }
    },
  });

  /** Assistants' names, looked up once per answer. */
  const assistantNames = () => {
    const known = new Map<string, Promise<string>>();
    return (clientId: string): Promise<string> => {
      if (clientId === 'app') return Promise.resolve(brand.name);
      const remote = clientId.startsWith(REMOTE_CLIENT)
        ? parseId('remoteAssistant', clientId.slice(REMOTE_CLIENT.length))
        : null;
      if (!known.has(clientId) && remote)
        known.set(
          clientId,
          storage.system.remoteAssistants
            .get(remote)
            .then((assistant) => assistant?.name ?? 'An assistant'),
        );
      if (!known.has(clientId))
        known.set(
          clientId,
          auth.accounts
            .clientName(clientId)
            .then((name) => name ?? 'An assistant')
            .catch(() => 'An assistant'),
        );
      return known.get(clientId)!;
    };
  };

  const services: Services = {
    ...shared,
    contract,
    loaded,
    value,
    publicUrl,
    links,
    brand,
    brandNamed,
    path: (link) => onServer(link, publicUrl),
    storage,
    registry,
    off,
    shouldThrottle,
    refreshOff: () => paused.refresh(),
    slugOf,
    connections,
    devices,
    access,
    permissions,
    shareLinks,
    people,
    hookContext,
    auth,
    mcpAuth,
    oidc,
    social,
    retryAt,
    mail,
    federation,
    federationKids,
    federationFor: federationAt,
    crossServer,
    blocks,
    reports,
    mcp,
    notifier,
    events,
    questions,
    guests,
    pushDevices: new PushDevices(storage, pushChannel, clients),
    keyChain: new KeyChain({ store: storage.system.keys, vault: keyring.vault }),
    accountLocks,
    assistantNames,
    mayConnect: (userId, connectorId) => custom.mayUse(userId, connectorId),
    custom,
    customStore,
  };
  return services;
}

/**
 * A headless server joins the federation by itself (D66), once it can be
 * reached, since central reads this server's handshake while registering it.
 */
export function announcement(s: Services): { key: string; run: () => Promise<void> } | undefined {
  const { headless, federation, value, publicUrl, log, clients } = s;
  const entry = value.federation;
  if (!headless?.federation || !federation || !entry || !clients.central) return undefined;
  const central = clients.central.name;
  return {
    key: JSON.stringify([
      publicUrl,
      value.serverName,
      value.contact,
      entry.name,
      entry.apiKey,
      s.federationKids,
    ]),
    run: async () => {
      const result = await askCentral(
        log,
        () => register(federation, value.contact),
        entry.name,
        publicUrl,
        central,
      );
      if (typeof result === 'string') throw new Error(result);
    },
  };
}

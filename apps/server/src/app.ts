/**
 * The whole server as one Hono app (D95). Adapters build it once with
 * `createEmbassy`, given the platform's storage and fetch, and serve
 * `embassy.fetch` (through `serveEmbassy`).
 *
 * Before setup, the server answers only its setup page: whoever has the deploy
 * secret names the server's address and creates the first account, which is
 * the admin. After that, every request reads the admin's settings (one row)
 * and is served by the server those settings describe, rebuilt when they
 * change (`EmbassyRuntime`; see `./settings.ts`).
 *
 * This file composes: the outer app (`/health`, the limits at the edge, the
 * deployment's routes, `/assets/*`, `/jobs/run`), and for each settings row
 * the services (`./services.ts`), the middleware every route shares (who
 * is asking, same-origin checks, the limits) and the route modules in
 * `./routes/`, in the order their paths need. Every failure ends in one
 * `onError` (`./errors.ts`).
 *
 * `/assets/*` (the stylesheet, fonts and art from `@embassys/design`) is
 * served before setup too, so the setup page has its look.
 */
import { DirectPush, type PushCredentials } from './push/index.ts';
import { es256Key, rs256Key } from './push/jwt.ts';
import { createAuth } from '@embassys/auth';
import { fromB64url, Keyring, onServer } from '@embassys/core';
import { ASSETS, STYLESHEET } from '@embassys/design';
import type { Storage } from '@embassys/storage';
import { web as ownWeb } from '@embassys/web';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { csrf } from 'hono/csrf';
import { apiError, trace } from './api.ts';
import { bodySizeLimit } from './body-limit.ts';
import { brandProblems, resolveBrand } from './brand.ts';
import { ClientContract } from './client-contract.ts';
import { phoneSession, resolveClients } from './clients.ts';
import { ConnectorPlugins, defaultConnectors } from './connectors.ts';
import { edgeLimit, v1Limit } from './edge.ts';
import { onError, unexpected } from './errors.ts';
import { connectorsReadFor, deploymentOf, writeDeployment } from './headless.ts';
import { jobRoutes, runJobs } from './jobs.ts';
import { GUEST_RETENTION_DAYS } from './guests.ts';
import { sweepStandIns, sweepUnconfirmed } from './people.ts';
import { limits } from './limits.ts';
import { safeLog } from './log.ts';
import { StartProblem } from './start-problem.ts';
import { observedThrottle, safeObserve } from './observe.ts';
import { authenticate, requireAdmin, requireUser, type Env } from './principal.ts';
import { requestContextOf, requestEnv } from './request-context.ts';
import { accessRoutes } from './routes/access.ts';
import { activityRoutes } from './routes/activity.ts';
import { connectorAdminRoutes } from './routes/admin/connectors.ts';
import { emailAdminRoutes } from './routes/admin/email.ts';
import { federationAdminRoutes } from './routes/admin/federation.ts';
import { peopleAdminRoutes } from './routes/admin/people.ts';
import { serverAdminRoutes } from './routes/admin/server.ts';
import { signInAdminRoutes } from './routes/admin/sign-in.ts';
import { appPage, appPageRoutes } from './routes/app-pages.ts';
import { authRoutes } from './routes/auth.ts';
import { catalogRoutes } from './routes/catalog.ts';
import { connectionRoutes } from './routes/connections.ts';
import { developerRoutes } from './routes/developers.ts';
import { credentialRoutes } from './routes/credentials.ts';
import { questionRoutes } from './routes/questions.ts';
import { deviceRoutes } from './routes/devices.ts';
import { discoveryRoutes } from './routes/discovery.ts';
import { federationRoutes } from './routes/federation.ts';
import { grantRoutes } from './routes/grants.ts';
import { dataAccessRoutes } from './routes/data-access.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { meRoutes } from './routes/me.ts';
import { mobileRoutes } from './routes/mobile.ts';
import { nicknameRoutes } from './routes/nicknames.ts';
import { otherServerRoutes } from './routes/other-servers.ts';
import { keyRoutes } from './routes/keys.ts';
import { blockRoutes } from './routes/blocks.ts';
import { pushDeviceRoutes } from './routes/push-devices.ts';
import { requestRoutes } from './routes/requests.ts';
import { guestRoutes } from './routes/guests.ts';
import { reviewRoutes } from './routes/reviews.ts';
import { setup, setupRoutes } from './routes/setup.ts';
import { shareLinkRoutes } from './routes/share-links.ts';
import { EmbassyRuntime, type Server } from './runtime.ts';
import { healthResponse } from './serve.ts';
import {
  announcement,
  buildServices,
  linksFor,
  type Ports,
  type RouteModule,
  type Services,
  type EmbassyBase,
} from './services.ts';
import { Settings, type LoadedSettings } from './settings.ts';
import type { Embassy, EmbassyOptions, JobsReport } from './embassy.ts';
import type { Fetch } from '@embassys/connector-sdk';

/**
 * The route modules, in the order they are registered: where two answer the
 * same path, the first wins (the phone apps' return before the app's pages,
 * `/app/api/*` before `/app/*`).
 */
const ROUTES: RouteModule[] = [
  discoveryRoutes,
  authRoutes,
  mcpRoutes,
  setupRoutes,
  mobileRoutes,
  otherServerRoutes,
  appPageRoutes,
  federationRoutes,
  meRoutes,
  activityRoutes,
  catalogRoutes,
  credentialRoutes,
  pushDeviceRoutes,
  nicknameRoutes,
  blockRoutes,
  keyRoutes,
  shareLinkRoutes,
  deviceRoutes,
  guestRoutes,
  requestRoutes,
  grantRoutes,
  dataAccessRoutes,
  accessRoutes,
  reviewRoutes,
  questionRoutes,
  connectionRoutes,
  developerRoutes,
  serverAdminRoutes,
  connectorAdminRoutes,
  emailAdminRoutes,
  federationAdminRoutes,
  signInAdminRoutes,
  peopleAdminRoutes,
];

/** The paths whose routes read the browser's session (a phone's is read on every path). */
const SESSION_PATHS =
  /^\/(v1|auth|app\/api)\/|^\/(app\/login|app\/mobile\/return|account\/password|requests\/[^/]+)?\/?$/;

/** `/v1` routes anyone may call: the catalog, a share link's read, an invite, an attachment upload or download, and connecting's own redirects. */
const PUBLIC_V1 = [
  '/v1/catalog',
  '/v1/share-links/redeem',
  '/v1/invites/accept',
  '/v1/attachment-download',
  '/v1/attachment-download/:id',
  '/v1/attachment-upload/:id',
  '/v1/connections/:connector/start',
  '/v1/connections/:connector/callback',
];

/** What the app's pages read before anyone is signed in. */
const PUBLIC_APP_API = [
  '/app/api/sign-in',
  // The privacy policy and terms, which anyone may read, and Google's consent screen links to.
  '/app/api/legal',
  '/app/api/invites/:token',
  // Other servers this browser signs in to, before or without an account here (D152).
  '/app/api/servers',
  '/app/api/servers/active',
  '/app/api/servers/remove',
];

const MCP_CORS = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: [
    'authorization',
    'content-type',
    'mcp-protocol-version',
    'mcp-session-id',
    'last-event-id',
  ],
  exposeHeaders: ['www-authenticate', 'mcp-session-id'],
});

/**
 * What another deployment's web app calls from the browser once someone signed
 * in here through it (D152): the client API, the app's own reads, and the
 * phone sign-in it shares.
 */
const WEB_APP_PATHS = [
  '/v1/*',
  '/app/api/setup',
  '/app/api/requests/*',
  '/auth/mobile/start',
  '/auth/mobile/exchange',
  '/auth/mobile/logout',
];

/** The server for one settings row: its services, the middleware every route shares, and the routes. */
function serverApp(s: Services): Hono<Env> {
  const { publicUrl, headless, ports } = s;
  const app = new Hono<Env>();
  app.use('*', trace());
  app.use('*', async (_c, next) => {
    await s.refreshOff();
    await next();
  });
  // Discovery is public and read by browser-based clients too.
  app.use('/.well-known/*', cors({ origin: '*', allowMethods: ['GET', 'HEAD', 'OPTIONS'] }));
  // Other deployments' web apps, by origin, with the session in a header: no
  // cookie is ever sent or accepted across sites (D152).
  if (s.clients.webApps.length) {
    const webApps = cors({
      origin: (origin) => (s.clients.webApps.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['accept', 'content-type', ...s.clients.sessionHeaders],
      exposeHeaders: ['x-next-cursor', 'x-total-count'],
      maxAge: 600,
    });
    for (const path of WEB_APP_PATHS) app.use(path, webApps);
  }
  // Who is asking, once; a phone app's session that ended is refused outright.
  app.use('*', authenticate(s.auth, SESSION_PATHS, s.clients));
  // Same origin only for every change a browser's session can make: /v1, setup and recovery here, sign-out and allowing an assistant
  // in ./routes/auth.ts and ./routes/credentials.ts, Better Auth's own on
  // /api/auth. A phone's session is a header no other site can send, so its
  // requests skip the check: a body-less DELETE from the Android app has no
  // content type, which the check takes for a form, and no Origin.
  const sameOrigin = csrf({ origin: publicUrl });
  // Staged attachment uploads carry their own single-use vault-sealed token in
  // `X-Upload-Token` and never read session cookies, so non-browser clients can PUT directly.
  app.use('/v1/*', (c, next) =>
    phoneSession(c.req.raw.headers, s.clients) === undefined &&
    !c.req.path.startsWith('/v1/attachment-upload/')
      ? sameOrigin(c, next)
      : next(),
  );
  // The limiter again once the caller is known, by route pattern (D61).
  if (ports.shouldThrottle) app.use('/v1/*', v1Limit(ports.shouldThrottle));
  app.use('/setup', csrf({ origin: publicUrl }));
  app.use('/recover', csrf({ origin: publicUrl }));
  // A headless server's settings come from its deployment (D66): it has no
  // admin API, and no way back in with the deploy secret.
  if (headless) {
    const noAdmin = (c: Context) =>
      apiError(
        c,
        404,
        'set_by_deployment',
        'This server has no admin pages: its settings come from its deployment.',
      );
    app.all('/v1/admin', noAdmin);
    app.all('/v1/admin/*', noAdmin);
    app.post('/recover', noAdmin);
  }
  // Signed in for the signed-in person's API and the app's own; admins for the admin API.
  app.use('/v1/*', requireUser({ public: PUBLIC_V1 }));
  app.use('/v1/admin/*', requireAdmin());
  app.use('/app/api/*', requireUser({ public: PUBLIC_APP_API }));
  for (const routes of ROUTES) routes(app, s);
  // A browser opening an address nothing serves lands in the app, as an
  // unknown address under /app does; anything else gets the API's answer.
  app.notFound((c) =>
    c.req.method === 'GET' && /\btext\/html\b/.test(c.req.header('accept') ?? '')
      ? c.redirect('/app', 302)
      : apiError(c, 404, 'not_found', 'nothing is served at this address'),
  );
  app.onError(onError(s.log, s.observe));
  return app;
}

/** The server before setup: the app's setup page and nothing else. */
function unconfiguredApp(base: EmbassyBase): Hono<Env> {
  const { web, options, headless } = base;
  const named = resolveBrand(options.brand, headless?.brand, null);
  const app = new Hono<Env>();
  app.use('*', trace());
  app.get('/app/api/sign-in', (c) =>
    c.json(
      {
        setup: true,
        sign_in_links: false,
        oidc: null,
        password: true,
        recover: true,
        server_name: null,
        public_url: new URL(c.req.url).origin,
        ...(named.named ? { brand: named.brand } : {}),
      },
      200,
      { 'cache-control': 'no-store' },
    ),
  );
  const notSetUp = (c: Context) =>
    apiError(c, 503, 'not_set_up', 'This server is not set up yet. Open /setup.');
  // The app's own API answers as the rest of the API does, never with a page.
  app.all('/app/api/*', notSetUp);
  app.all('/app', (c) => appPage(c, web, app, new URL(c.req.url).origin));
  app.all('/app/*', (c) => appPage(c, web, app, new URL(c.req.url).origin));
  app.post('/setup', (c) => setup(base, c, null));
  // The setup page, where the deployment's links put it.
  const setupPage = (c: Context) => {
    const origin = new URL(c.req.url).origin;
    return onServer(linksFor(origin, options.links).setup(), origin);
  };
  for (const path of ['/', '/setup', '/login']) app.get(path, (c) => c.redirect(setupPage(c)));
  app.all('*', notSetUp);
  app.onError(onError(base.log, base.observe));
  return app;
}

/** Builds the server for a settings row. */
async function buildServer(
  loaded: LoadedSettings,
  base: EmbassyBase & { rawStorage: Storage },
): Promise<Server> {
  const s = await buildServices(loaded, base);
  return {
    app: serverApp(s),
    auth: s.auth,
    notifier: s.notifier,
    events: s.events,
    guests: s.guests,
    sweepStandIns: (now) => sweepStandIns(s.auth, s.storage, now),
    sweepUnconfirmed: (now) => sweepUnconfirmed(s.auth, s.storage, now),
    reconcileWrites: () => s.permissions.reconcileWrites(),
    drainAudit: () => s.access.events.drain(),
    sweepUploads: (now = new Date()) => s.permissions.sweepUploads(now, 5000),
    retryAt: s.retryAt,
    announce: announcement(s),
  };
}

/**
 * The server's push channel (D143) from the deployment's credentials, each
 * key checked once at start so a bad one stops the server rather than every send.
 */
async function pushChannel(
  credentials: PushCredentials | undefined,
  fetcher: Fetch,
  http2Fetch: Fetch | undefined,
): Promise<DirectPush | null> {
  if (!credentials?.apns && !credentials?.fcm) return null;
  const problems: string[] = [];
  if (credentials.apns)
    await es256Key(credentials.apns.privateKey).catch(() =>
      problems.push('push.apns.privateKey must be the .p8 key from Apple (PKCS #8, P-256)'),
    );
  if (credentials.fcm)
    await rs256Key(credentials.fcm.privateKey).catch(() =>
      problems.push("push.fcm.privateKey must be the service account's private_key (PKCS #8, RSA)"),
    );
  if (problems.length) throw new StartProblem(`Invalid push:\n- ${problems.join('\n- ')}`);
  return new DirectPush({ credentials, fetch: fetcher, http2Fetch });
}

/**
 * Builds a server: opens the keyring with the deploy secret, checks the
 * options once (clients, brand, connectors, fixed settings), writes fixed
 * settings into the row, and answers every request with the server for the
 * current settings row (see the module comment).
 */
export async function createEmbassy(options: EmbassyOptions): Promise<Embassy> {
  const { platform, security = {}, scale = {}, timing = {} } = options;
  const hooks = options.hooks ?? {};
  const observe = safeObserve(scale.observe);
  const log = safeLog(platform.log);
  const given = platform.fetch;
  const ports: Ports = {
    storage: options.storage,
    // Called through a function, so Workers' `fetch` keeps its `this`.
    fetch: given ?? ((input, init) => fetch(input, init)),
    fetchClientMetadata: platform.fetchClientMetadata,
    connectorFetch: platform.connectorFetch,
    clientIp: platform.clientIp,
    postWebhook: platform.postWebhook,
    publicFetch: platform.publicFetch,
    push: await pushChannel(
      options.push,
      given ?? ((input, init) => fetch(input, init)),
      platform.http2Fetch,
    ),
    rootKey: security.rootKey,
    signer: security.signer,
    federationAlg: security.federationAlg,
    shouldThrottle: observedThrottle(security.throttle, observe),
    credentials: security.credentials,
    auditSinks: security.audit?.sinks ?? [],
    auditFailClosed: security.audit?.failClosed ?? false,
    cache: scale.cache,
    blobs: scale.blobs,
    rateLimits: scale.rateLimits,
    decisions: scale.decisions,
    jobsAfterRequests: scale.jobs !== 'external',
    requestWaitMs: timing.requestWaitMs,
    deviceWaitMs: timing.deviceWaitMs,
    guestRetentionDays: timing.guestRetentionDays ?? GUEST_RETENTION_DAYS,
    quickRetries: timing.quickRetries !== false,
    sleep: options.testing?.sleep,
  };
  if (!Number.isFinite(ports.guestRetentionDays) || ports.guestRetentionDays <= 0)
    throw new StartProblem(
      'Invalid timing:\n- timing.guestRetentionDays must be a number of days above 0',
    );
  const rawStorage = ports.storage;
  // The connectors, checked once: every settings row registers them all (D109).
  const plugins = new ConnectorPlugins(options.connectors ?? defaultConnectors());
  // Fixed settings, checked once (D66); read from the environment, with the same connectors.
  const fixed = options.settings && options.settings !== 'stored' ? options.settings : undefined;
  const headless = fixed ? deploymentOf(fixed, plugins) : undefined;
  const read = fixed ? connectorsReadFor(fixed) : undefined;
  const unread = read ? plugins.configuredByEnv().filter((id) => !read.includes(id)) : [];
  if (unread.length)
    throw new StartProblem(
      `Invalid configuration:\n- the connectors ${unread.join(', ')} were not given to settingsFromEnv, so their variables were not read`,
    );
  const keyring = await Keyring.open({
    secret: options.secret,
    previous: options.previousSecret,
    settings: rawStorage.system.settings,
    rootKey: ports.rootKey,
  });
  // The phone apps, central and the identifiers they know the server by (D112),
  // and the deployment's brand (D113), checked once.
  const clients = resolveClients(options.clients);
  const brandProblem = options.brand
    ? brandProblems(options.brand, (field) => `brand.${field}`)
    : [];
  if (brandProblem.length) throw new StartProblem(`Invalid brand:\n- ${brandProblem.join('\n- ')}`);
  if (headless?.federation && !clients.central)
    throw new StartProblem(
      'Invalid configuration:\n- settings.federation (EMBASSY_CENTRAL_NAME) is set, but the deployment names no central (clients.central)',
    );
  const contract = new ClientContract(plugins.list);
  const settings = new Settings(
    rawStorage.system.settings,
    keyring.vault,
    ports.cache,
    log,
    plugins,
  );
  if (headless)
    await writeDeployment(settings, headless, (publicUrl, providerId) =>
      createAuth({
        publicUrl,
        secret: keyring.authSecret,
        storage: rawStorage,
        fetchClientMetadata: ports.fetchClientMetadata,
      }).accounts.forgetSignIns(providerId),
    );

  /** The client's address: what the request's platform said, else the `clientIp` port's reading. */
  function clientIp(c: Context): string | null {
    const given = requestContextOf(c.env)?.clientIp;
    if (given !== undefined) return given;
    return ports.clientIp?.(c.req.raw) ?? null;
  }

  const rateLimits = scale.rateLimits ?? rawStorage.system.rateLimits;
  const runtime: EmbassyRuntime = new EmbassyRuntime({
    settings,
    build: (loaded) => buildServer(loaded, base),
    rateLimits,
    jobs: () => jobs(),
    jobsAfterRequests: ports.jobsAfterRequests,
    log,
  });
  const base: EmbassyBase & { rawStorage: Storage } = {
    options,
    ports,
    hooks,
    log,
    observe,
    keyring,
    settings,
    plugins,
    contract,
    headless,
    clients,
    web: options.web ?? ownWeb,
    runtime,
    clientIp,
    limits: limits(rateLimits),
    bootstrapped: { done: false },
    rawStorage,
  };
  const unconfigured = unconfiguredApp(base);

  /** The job, and on a set-up server what it does for notifications (D59). */
  async function jobs(now?: Date): Promise<JobsReport> {
    const started = performance.now();
    try {
      const server = await runtime.server();
      // Delete expired external blobs before `runJobs` removes their DB metadata rows (D271).
      if (server) await server.sweepUploads(now);
      const report = await runJobs(rawStorage, now);
      let guests = 0;
      let standIns = 0;
      let unconfirmed = 0;
      let writes = { lapsed: 0, resolved: 0 };
      let audit = { recorded: 0, waiting: 0 };
      if (server) {
        await server.notifier.jobs();
        await server.events.jobs();
        guests = await server.guests.sweep(now);
        standIns = await server.sweepStandIns(now);
        unconfirmed = await server.sweepUnconfirmed(now);
        // The outbox first, so a write's events are in order before it is resolved.
        audit = await server.drainAudit();
        writes = await server.reconcileWrites();
      }
      const done = {
        ...report,
        guests,
        standIns,
        unconfirmed,
        lapsedWrites: writes.lapsed,
        resolvedWrites: writes.resolved,
        auditRecorded: audit.recorded,
        auditWaiting: audit.waiting,
        nextDueAt: await rawStorage.system.cleanup.nextDue(),
      };
      observe({
        kind: 'jobs',
        ms: performance.now() - started,
        nextDueAt: done.nextDueAt,
        failed: false,
        auditWaiting: done.auditWaiting,
      });
      return done;
    } catch (error) {
      observe({ kind: 'jobs', ms: performance.now() - started, nextDueAt: null, failed: true });
      throw error;
    }
  }

  const app = new Hono();
  // Liveness only: answered without the database, so a database blip does not
  // take a healthy server out of its provider's rotation.
  app.get('/health', () => healthResponse());
  // Here rather than in the server built from the settings, so a refusal at the edge carries it too.
  app.use('/mcp', MCP_CORS);
  // Default baseline security headers on every response, preserving route-specific headers.
  app.use('*', async (c, next) => {
    await next();
    const headers = c.res.headers;
    if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
    if (!headers.has('x-frame-options')) headers.set('x-frame-options', 'DENY');
    if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'no-referrer');
    if (!headers.has('permissions-policy'))
      headers.set(
        'permissions-policy',
        'geolocation=(), camera=(), microphone=(), payment=(), usb=()',
      );
    if (!headers.has('cross-origin-resource-policy'))
      headers.set('cross-origin-resource-policy', 'same-origin');
    const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.slice(0, -1);
    if (proto === 'https' && !headers.has('strict-transport-security'))
      headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  });
  // Before anything reads a body (D130).
  app.use('*', bodySizeLimit());
  // The deployment's limiter, before any token or session is checked and
  // before the deployment's own routes (D61, D86).
  const shouldThrottle = ports.shouldThrottle;
  if (shouldThrottle) {
    app.use('/mcp', edgeLimit(shouldThrottle, 'edge', clients));
    app.use('/v1/*', edgeLimit(shouldThrottle, 'edge', clients));
    app.use('*', edgeLimit(shouldThrottle, 'auth', clients));
  }
  hooks.routes?.(app, { publicUrl: headless?.publicUrl ?? null, clientIp });

  app.get('/assets/*', (c) => {
    // The app's own files are named after their content.
    const script = base.web.files[c.req.path];
    if (script !== undefined)
      return c.body(script, 200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      });
    const asset = ASSETS[c.req.path];
    if (!asset) return apiError(c, 404, 'not_found', 'Not found');
    return c.body(asset.base64 ? fromB64url(asset.body) : asset.body, 200, {
      'content-type': asset.type,
      // The stylesheet's name changes with its content; fonts and art keep theirs.
      'cache-control':
        c.req.path === STYLESHEET ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
      'x-content-type-options': 'nosniff',
    });
  });
  jobRoutes(app, { storage: rawStorage, run: () => jobs(), token: options.jobsToken });
  app.all('*', async (c) => {
    const server = await runtime.server();
    if (!server) return unconfigured.fetch(c.req.raw, c.env);
    const response = await server.app.fetch(c.req.raw, c.env);
    runtime.served(server);
    return response;
  });
  app.onError((error, c) => unexpected(log, observe, c, error));

  const idle = () => runtime.idle();
  return {
    app,
    async fetch(request, context = {}) {
      const response = await app.fetch(request, requestEnv({ clientIp: context.clientIp }));
      // Better Auth finishes its start-up writes beside the first requests. Asked after the
      // request, so it covers a server rebuilt by this request (settings just changed);
      // otherwise, where the platform freezes the instance after the response (Workers,
      // Lambda), those writes are cut off and every later request waits for them.
      context.waitUntil?.(idle());
      return response;
    },
    runJobs: jobs,
    idle,
    // One indexed read of a key nothing writes: the database answers, and nothing else is asked.
    ready: async () => void (await rawStorage.system.settings.get('ready-probe')),
  };
}

/**
 * The web app (D25) on TanStack Start (D40) at `/app`, and what the
 * server still answers around it: what the app's pages read before and
 * after sign-in (`/app/api/*`), the sign-in page going straight to the
 * provider when it is the only way in, old addresses leading into the app,
 * and the pages the server renders itself (changing a password, privacy,
 * terms).
 */
import { publishes } from './developers.ts';
import { SOCIAL_LABELS, SOCIAL_PROVIDERS, signedOAuthQuery } from '@embassys/auth';
import type { RequestAsker } from '@embassys/contracts';
import { parseId } from '@embassys/storage';
import type { WebApp } from '@embassys/web';
import type { Context, Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { apiError } from '../api.ts';
import { appPath } from '../app-paths.ts';
import { askerOf } from '../asker.ts';
import { setupCatalog } from '../catalog.ts';
import { APP_CALLBACK } from '../connections-api.ts';
import { pageError } from '../errors.ts';
import type { LegalView } from '../pages.ts';
import { signedInOf, userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';
import { takeResume } from '../resume.ts';
import { activeServer, otherServers } from './other-servers.ts';
import { onlyProvider, secondStepOffered, startOidc } from '../sign-in.ts';

/** The only methods a page reads with while it is rendered. */
const READS = new Set(['GET', 'HEAD']);

/**
 * Renders a page of the app with its data, which the app reads from
 * `handler` as the visitor, with no network hop. The page only reads: a
 * change it asked for while rendering is refused, so the visitor's cookie,
 * passed on with this server's own origin, never makes one.
 */
export function appPage(
  c: Context,
  web: WebApp,
  handler: Hono<any>,
  origin: string,
): Promise<Response> {
  const cookie = c.req.header('cookie');
  return web.render(c.req.raw, {
    nonce: crypto.randomUUID().replaceAll('-', ''),
    // The other servers this browser signs in to, which alone the page may call (D152).
    servers: otherServers(c),
    server: activeServer(c),
    api: (path, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (!READS.has(method))
        return Promise.resolve(
          Response.json(
            {
              error: 'forbidden',
              reason: 'read_only',
              message: 'a page reads only while it is rendered',
              trace_id: c.get('traceId') ?? null,
            },
            { status: 403, headers: { 'cache-control': 'no-store' } },
          ),
        );
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      headers.set('origin', origin);
      return Promise.resolve(
        handler.fetch(new Request(new URL(path, origin), { ...init, headers }), c.env),
      );
    },
  });
}

/**
 * The hints the sign-in page passes on to the provider (as `providerHints`
 * in `apps/web/start/signin.tsx`), and `max_age=0` right after signing out,
 * so the provider asks again rather than sign the browser straight back in.
 */
function loginHints(query: Record<string, string>): Record<string, string> {
  const hints: Record<string, string> = {};
  if (query.screen_hint === 'sign-in' || query.screen_hint === 'sign-up')
    hints.screen_hint = query.screen_hint;
  if (query.max_age === '0' || query.signed_out === '1') hints.max_age = '0';
  return hints;
}

/** An old page's address, now a page of the app: the same query, at its new path. */
function moved(c: Context, path: string): Response {
  return c.redirect(path + new URL(c.req.url).search);
}

/** The privacy policy and terms Google's consent screen links to: the admin's own, or the built-in ones. */
async function legalView({
  auth,
  value,
  publicUrl,
  mail,
  brand,
  clients,
}: Services): Promise<LegalView> {
  const firstAdmin = (await auth.accounts.list()).find((person) => person.role === 'admin');
  return {
    brand,
    centralName: clients.central?.name ?? null,
    serverName: value.serverName,
    publicUrl,
    contact: value.contact ?? firstAdmin?.email ?? null,
    mailVia: mail?.via ?? null,
  };
}

export const appPageRoutes: RouteModule = (app, s) => {
  const { auth, value, publicUrl, headless, oidc, social, mail, registry, contract, off, web } = s;
  const { links, path } = s;

  // Setup, sign-in, invites, password resets, recovery and consent are the
  // app's pages now; the old addresses (in links already sent) lead there.
  app.get('/setup', (c) => moved(c, path(links.setup())));
  app.get('/login', (c) => moved(c, path(links.login())));
  app.get('/recover', (c) => moved(c, path(links.recover())));
  app.get('/reset-password', (c) => moved(c, path(links.resetPassword())));
  app.get('/consent', (c) => moved(c, path(links.consent())));
  app.get('/invite/:token', (c) => moved(c, path(links.invite(c.req.param('token')))));

  // What the app's sign-in pages show before anyone is signed in.
  app.get('/app/api/sign-in', async (c) =>
    c.json(
      {
        setup: !headless && (await auth.accounts.countAdmins()) === 0,
        sign_in_links: Boolean(value.signInLinks && mail),
        // The provider's button, and whether signing in there can make an account.
        oidc: value.oidc
          ? {
              label: value.oidc.label,
              sign_up: value.oidc.signUp === 'open',
              available: Boolean(oidc),
            }
          : null,
        // Google's and Apple's buttons (D190), in that order, for those the server can use.
        // Apple's says whether the apps' own button signs in too (`native`, D250).
        providers: SOCIAL_PROVIDERS.flatMap((id) => {
          const entry = social[id];
          if (!entry) return [];
          const native = id === 'apple' && Boolean(social.apple?.appIds?.length);
          return [
            {
              id,
              label: SOCIAL_LABELS[id],
              sign_up: entry.signUp === 'open',
              ...(native ? { native } : {}),
            },
          ];
        }),
        password: value.passwordSignIn,
        // Codes, and signing up, by email (D191): only while someone sends email.
        email_codes: Boolean(value.emailCodes && mail),
        email_sign_up: Boolean(
          value.emailSignUp === 'open' && mail && (value.emailCodes || value.passwordSignIn),
        ),
        // Passkeys (D192), except where the provider is the only way in and
        // the page goes straight there.
        passkeys: onlyProvider(s) === null,
        // A headless server has no recovery with the deploy secret (D66).
        recover: !headless,
        server_name: value.serverName,
        public_url: publicUrl,
        // Only the deployment's brand: the app names the server otherwise (D113).
        ...(s.brandNamed ? { brand: s.brand } : {}),
      },
      200,
      { 'cache-control': 'no-store' },
    ),
  );

  // What the privacy policy and terms say, for anyone (`/privacy`, `/terms` below).
  app.get('/app/api/legal', async (c) => {
    const view = await legalView(s);
    return c.json(
      {
        server_name: view.serverName,
        public_url: view.publicUrl,
        contact: view.contact,
        mail_via: view.mailVia,
        central_name: view.centralName,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // The app that asks a signed-in person for access, and who that person is, for the consent page.
  app.get('/app/api/consent', async (c) => {
    const { name, email, userId } = userOf(c);
    const clientId = c.req.query('client_id');
    if (!clientId) throw pageError(400, 'This link is missing its request.');
    const client = await auth.client(clientId, c.req.raw.headers);
    if (!client) throw pageError(404, 'The app asking for access is not registered.');
    return c.json(
      {
        client_name: client.client_name ?? clientId,
        client_uri: client.client_uri ?? null,
        scopes: (c.req.query('scope') ?? '').split(' ').filter(Boolean),
        // The browser may still be signed in from before: the page says as whom.
        signed_in: { name, email },
        // Locked accounts open for the app only from this device (D201).
        locked: (await s.accountLocks.lockedRoot(userId)) !== null,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // Who asks, as the server checked it (D139), for the owner's request page:
  // the client API's `UserBrief` has no address.
  app.get('/app/api/requests/:id/asker', async (c) => {
    const user = userOf(c);
    const id = parseId('permission', c.req.param('id'));
    const view = id ? await s.permissions.get(user.userId, id) : null;
    const account =
      view && view.permission.ownerId === user.userId
        ? await auth.accounts.find(view.permission.holderId)
        : null;
    if (!account) return apiError(c, 404, 'request_not_found', 'no such request');
    const asker: RequestAsker = askerOf(account);
    return c.json(asker, 200, { 'cache-control': 'no-store' });
  });

  app.get('/app/api/setup', async (c) => {
    const admin = userOf(c).role === 'admin' && !headless;
    return c.json(
      {
        ...(await setupCatalog(registry, contract, off)),
        // Where the app sends the provider back: the only `redirect_uri` /v1/connections/start accepts.
        callback_url: `${publicUrl}${APP_CALLBACK}`,
        mcp_url: `${publicUrl}/mcp`,
        // Embassy's addition: the app's account menu links admins to /admin (D36).
        admin,
        // For the admin's finish-setup card on Home: whether the server sends email yet.
        ...(admin ? { email_set_up: mail !== null } : {}),
        // Embassy's addition: the menu links to the password page only while passwords sign in.
        password: value.passwordSignIn,
        // Embassy's addition (D212): the menu links to the developer portal while custom connectors are on.
        developers: value.customConnectors === 'on',
        // Embassy's addition (D212): someone who has published a connector has Developers in the nav.
        developer: value.customConnectors === 'on' && (await publishes(s, userOf(c).userId)),
        // Embassy's additions (D192): the account page's two-step sign-in and passkeys.
        second_step: secondStepOffered(s),
        passkeys: onlyProvider(s) === null,
        // Embassy's addition (D260): Home lists questions for your agents only while they are on.
        questions: value.agentQuestions,
        // Embassy's addition (D264): whether email and calendar tools may be set to Auto.
        auto_approval: value.autoApproval,
        // Embassy's addition (D265): the clients registered for agents that ask for a client ID.
        agent_clients: await agentClients(auth, value.agentClientIds),
        server_name: value.serverName,
        ...(s.brandNamed ? { brand: s.brand } : {}),
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // The app's server functions: none in the server's own build, so closed
  // unless a deployment's own build calls them; then checked like /v1.
  if (web.serverFunctions) app.use('/app/_serverFn/*', csrf({ origin: publicUrl }));
  else
    app.all('/app/_serverFn/*', (c) =>
      apiError(c, 404, 'not_found', 'nothing is served at this address'),
    );

  // When the provider is the only way in, the sign-in page answers with the
  // provider itself, as the page would send the browser there anyway, so no
  // page is painted between signing out and the provider. The page still
  // shows a refusal, an assistant's sign-in to continue, a provider that
  // could not be reached, and every server that offers more than one way in.
  app.get('/app/login', async (c) => {
    // Back from "Use another account": the assistant's authorization goes on.
    const resume = takeResume(c, path(links.login()));
    if (resume) return c.redirect(resume);
    const provider = onlyProvider(s);
    const only =
      provider &&
      c.req.method === 'GET' &&
      !c.req.query('error') &&
      // A browser fetching the page ahead of a visit starts no sign-in.
      !/prefetch|prerender/.test(c.req.header('sec-purpose') ?? c.req.header('purpose') ?? '');
    if (only && !signedInOf(c)) {
      const next = appPath(c.req.query('next')) ?? path(links.home());
      const hints = loginHints(c.req.query());
      // An assistant's sign-in carries its signed authorization request (`sig`):
      // the provider's sign-in takes it along, so it comes back to consent, not Home.
      // Only the signed part: the page's own `signed_out` beside it is not signed.
      const search = new URL(c.req.url).search.slice(1);
      const oauthQuery = signedOAuthQuery(search);
      const started = await startOidc(auth, c, s.log, {
        provider,
        callbackURL: next,
        errorCallbackURL: oauthQuery
          ? `${path(links.login())}?${search}`
          : `${path(links.login())}?${new URLSearchParams({ next, ...hints })}`,
        hints,
        oauthQuery,
      });
      if (started) return started;
    }
    return appPage(c, web, app, publicUrl);
  });
  // The admin's own privacy policy and terms replace the app's.
  app.get('/app/privacy', (c, next) => (value.privacyUrl ? c.redirect(value.privacyUrl) : next()));
  app.get('/app/terms', (c, next) => (value.termsUrl ? c.redirect(value.termsUrl) : next()));
  app.all('/app', (c) => appPage(c, web, app, publicUrl));
  app.all('/app/*', (c) => appPage(c, web, app, publicUrl));

  // Home is the app now.
  app.get('/', (c) => c.redirect(path(signedInOf(c) ? links.home() : links.login())));
  // Linked from the account menu, also another server's: the Password section
  // of Your account. With passwords off there is no password to change (D62).
  app.get('/account/password', (c) => {
    if (!signedInOf(c)) return c.redirect(path(links.login()));
    return c.redirect(path(links.account()) + (value.passwordSignIn ? '#password' : ''));
  });
  // The privacy policy and terms are the app's pages, or the admin's own.
  app.get('/privacy', (c) => c.redirect(value.privacyUrl ?? '/app/privacy'));
  app.get('/terms', (c) => c.redirect(value.termsUrl ?? '/app/terms'));

  // These pages moved into the app (step 3 of docs/web-app.md).
  app.get('/permissions', (c) => c.redirect(path(links.access('owner'))));
  app.get('/activity', (c) => c.redirect(path(links.activity())));
  app.get('/admin', (c) => moved(c, path(links.admin())));
  app.get('/admin/connectors/:connector', (c) =>
    moved(c, `${path(links.admin())}/${encodeURIComponent(c.req.param('connector'))}`),
  );
};

/**
 * The clients registered for agents that ask for a client ID (D265), in the
 * deployment's order, each with its client's name; an ID no client has any
 * more is left out.
 */
async function agentClients(
  auth: Services['auth'],
  ids: readonly string[],
): Promise<{ client_id: string; name: string | null }[]> {
  if (!ids.length) return [];
  const found = new Map((await auth.accounts.clients([...ids])).map((c) => [c.clientId, c]));
  return ids.flatMap((id) => {
    const client = found.get(id);
    return client ? [{ client_id: id, name: client.name?.trim() || null }] : [];
  });
}

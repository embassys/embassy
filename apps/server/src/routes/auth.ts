/**
 * Signing in and out: Better Auth (`/api/auth/*`: sign-in, the OAuth server
 * for assistants, token, registration, JWKS), wrong passwords counted per
 * account (D134) and wrong email codes per address (D191); signing out, ending the provider's session too where
 * the deployment says how (D80), and starting an assistant's authorization
 * again for another account; and the app's `/auth/login`. Every
 * change is same-origin only (`csrf`, which checks `Origin`): the app sends
 * no token of its own.
 */
import { AUTH_BASE_PATH } from '@embassys/auth';
import { fromB64url } from '@embassys/keys';
import type { Id } from '@embassys/storage';
import * as z from 'zod';
import { csrf } from 'hono/csrf';
import { appPath } from '../app-paths.ts';
import { signedInOf } from '../principal.ts';
import { rememberResume } from '../resume.ts';
import type { RouteModule } from '../services.ts';

/** The account keys a device opened for an assistant it is letting in (D201). */
const handedKeys = z
  .array(
    z.strictObject({
      connection_id: z.string().min(1).max(100),
      account_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      /** Someone else's account, under this permission the person holds (D202). */
      permission_id: z.string().min(1).max(100).nullish(),
    }),
  )
  .max(200);

export const authRoutes: RouteModule = (app, s) => {
  const { auth, hooks, hookContext, publicUrl, links, path } = s;
  const login = path(links.login());

  // Wrong passwords are counted per account, and only for one that exists:
  // a guess at an address nobody has answers the same and writes nothing
  // (D134). A paused account still signs in with a link or the provider.
  app.post(`${AUTH_BASE_PATH}/sign-in/email`, async (c, next) => {
    const email = await c.req.raw
      .clone()
      .json()
      .then((body: { email?: unknown }) => body?.email)
      .catch(() => null);
    const account =
      typeof email === 'string' ? await auth.accounts.byEmail(email.trim().toLowerCase()) : null;
    if (account) await s.limits.check('password', account.id);
    await next();
    if (account && c.res.status === 401) await s.limits.add('password', account.id);
  });
  app.post(`${AUTH_BASE_PATH}/change-password`, async (c, next) => {
    const user = await auth.sessions.get(c.req.raw.headers);
    if (user) await s.limits.check('change-password', user.id);
    await next();
    if (user && c.res.status >= 400 && c.res.status < 500)
      await s.limits.add('change-password', user.id);
  });
  // Wrong codes are counted per address, by a keyed hash of it (D191): a
  // code is eight letters and digits (D226), and each takes only three tries.
  // Better Auth's own before hook puts the code in capitals without spaces
  // or dashes before it is checked; the other paths that take a code
  // (checking one without using it, changing an address) are refused.
  for (const codePath of [
    '/sign-in/email-otp',
    '/email-otp/verify-email',
    '/email-otp/reset-password',
  ])
    app.post(`${AUTH_BASE_PATH}${codePath}`, async (c, next) => {
      const email = await c.req.raw
        .clone()
        .json()
        .then((body: { email?: unknown }) => body?.email)
        .catch(() => null);
      const key =
        typeof email === 'string'
          ? await s.keyring.hashAddress(`email-code:${email.trim().toLowerCase()}`)
          : null;
      if (key) await s.limits.check('email-code', key);
      await next();
      if (key && c.res.status >= 400 && c.res.status < 500) await s.limits.add('email-code', key);
    });
  // Allowing an assistant with this person's accounts locked (D201): their
  // device sends the account keys it opened with the decision. They are kept
  // for the assistant, locked with the authorization code just issued to it,
  // and the decision goes on to Better Auth without them.
  app.post(`${AUTH_BASE_PATH}/oauth2/consent`, async (c) => {
    const body = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    if (!body || body.account_keys === undefined) return auth.handler(c.req.raw);
    const handed = handedKeys.safeParse(body.account_keys);
    const clientId =
      typeof body.oauth_query === 'string'
        ? new URLSearchParams(body.oauth_query).get('client_id')
        : null;
    if (!handed.success || body.accept !== true || !clientId)
      return c.json({ error: 'invalid_request', message: 'account_keys is not valid' }, 400);
    const user = await auth.sessions.get(c.req.raw.headers);
    if (!user) return auth.handler(c.req.raw);
    const owner = { userId: user.id as Id<'user'>, clientId };
    // Refused before the code is issued, so the assistant is never let in without them.
    const accounts = handed.data.map((a) => ({
      connectionId: a.connection_id,
      accountKey: fromB64url(a.account_key),
      permissionId: a.permission_id ?? null,
    }));
    await s.accountLocks.checkHanded(owner.userId, accounts);
    const { account_keys: _, ...decision } = body;
    const headers = new Headers(c.req.raw.headers);
    headers.delete('content-length');
    const response = await auth.handler(
      new Request(c.req.raw.url, { method: 'POST', headers, body: JSON.stringify(decision) }),
    );
    const answer = response.ok
      ? ((await response
          .clone()
          .json()
          .catch(() => null)) as { url?: unknown } | null)
      : null;
    const code =
      typeof answer?.url === 'string' ? new URL(answer.url).searchParams.get('code') : null;
    if (code) {
      await s.accountLocks.handOff(owner, code, accounts);
      // A phone's answer to this sign-in (D231) is spent: nothing keeps it.
      await s.storage.system.keys.removeSignInAsk(owner.userId);
    }
    return response;
  });
  app.on(['GET', 'POST'], `${AUTH_BASE_PATH}/*`, (c) => auth.handler(c.req.raw));

  // The app signs in here, naming the page to come back to.
  app.get('/auth/login', (c) => {
    const next = appPath(c.req.query('return_to'));
    return c.redirect(next ? `${login}?next=${encodeURIComponent(next)}` : login);
  });

  app.use('/auth/logout', csrf({ origin: publicUrl }));
  app.post('/auth/logout', async (c) => {
    // "Use another account" on an assistant's consent page sends its signed
    // request: the same authorization starts again, at the sign-in page.
    const body = (await c.req.json().catch(() => ({}))) as { oauth_query?: unknown } | null;
    const again =
      typeof body?.oauth_query === 'string'
        ? await auth.sessions.restartAuthorization(body.oauth_query)
        : null;
    // The sign-in page then has the provider ask again (D62). Beside the
    // signed request, `signed_out` is the page's own and not part of it.
    const back = again ? `${again}&signed_out=1` : `${login}?signed_out=1`;
    const returnTo = back.startsWith('/') ? `${publicUrl}${back}` : back;
    // Read before the session ends: whose provider sign-in to end too (D80).
    const user = hooks.onSignOut ? signedInOf(c) : null;
    const tokens = user ? await auth.accounts.oidcSignInTokens(user.userId) : null;
    const ended = await auth.sessions.signOut(c.req.raw.headers);
    let logoutUrl = back;
    const onSignOut = hooks.onSignOut;
    if (tokens && onSignOut) {
      const away = await Promise.resolve()
        .then(() => onSignOut({ tokens, returnTo, request: c.req.raw }, hookContext))
        .catch(() => null);
      // Only an https:// address: never a script or another scheme.
      if (away && URL.canParse(away) && new URL(away).protocol === 'https:') logoutUrl = away;
    }
    // However the browser comes back (the provider's logout returns only to
    // an address registered with it), the sign-in page resumes there.
    if (again) rememberResume(c, back, login, publicUrl.startsWith('https://'));
    const response = c.json({ logout_url: logoutUrl }, 200, { 'cache-control': 'no-store' });
    for (const cookie of ended.headers.getSetCookie())
      response.headers.append('set-cookie', cookie);
    return response;
  });
};

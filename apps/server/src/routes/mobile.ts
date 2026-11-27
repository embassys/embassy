/**
 * The phone apps' sign-in and connecting (`/auth/mobile/*`, as the Embassys
 * apps call it; docs/compatibility.md); see
 * `../mobile-auth.ts`.
 */
import type { Id } from '@embassys/storage';
import { MOBILE_SESSION_SECONDS, WEB_SESSION_SECONDS, type EmbassyAuth } from '@embassys/auth';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { SEALED, SealedValueError } from '@embassys/core';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import * as z from 'zod';
import { apiError, unauthenticated } from '../api.ts';
import { APP_CALLBACK, startProduct } from '../connections-api.ts';
import { parseBody } from '../errors.ts';
import {
  ANDROID_MARKER,
  CONFIRM_COOKIE,
  CONNECT_COOKIE,
  EXCHANGE_SECONDS,
  LOGIN_COOKIE,
  MOBILE_RETURN,
  PENDING_SECONDS,
  WEB_APP_RETURN,
  type PendingConnect,
  type Platform,
  type ProviderHints,
} from '../mobile-auth.ts';
import { appCallback, appOn, phoneSession } from '../clients.ts';
import { requireUser, signedInOf, userOf, type SignedIn } from '../principal.ts';
import type { RouteModule } from '../services.ts';
import { onlyProvider, startOidc } from '../sign-in.ts';

const platform = z.enum(['ios', 'android']).default('ios');
const clientState = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const startBody = z.strictObject({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: clientState,
  // Passed on to the OpenID Connect provider as a hint.
  screen_hint: z.enum(['sign-in', 'sign-up']).default('sign-in'),
  // Another server's web app (D152) names itself by its origin instead.
  platform: z.enum(['ios', 'android', 'web']).default('ios'),
  web_app: z.string().max(200).optional(),
});
const exchangeBody = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
/** The sign-in page's answer for a browser that was signed in already. */
const confirmForm = z.object({ choice: z.enum(['continue', 'another']) });
/** An app's own Sign in with Apple (D250): the iPhone's and the Mac's, which sign in as `ios`. */
const appleStartBody = z.strictObject({ platform: z.enum(['ios']).default('ios') });
const appleBody = z.strictObject({
  nonce: z.string().min(1).max(1024),
  identity_token: z.string().min(1).max(8192),
  authorization_code: z.string().min(1).max(1024),
  // Apple shares the name only on the first sign-in, and only with the app.
  given_name: z.string().trim().max(100).optional(),
  family_name: z.string().trim().max(100).optional(),
  platform: z.enum(['ios']).default('ios'),
});
/** The nonce's sealed contents: when it lapses, and for which app. */
const appleNonce = z.strictObject({
  random: z.string(),
  platform: z.enum(['ios']),
  until: z.number(),
});
const connectBody = z.strictObject({
  connector_slug: z.string().min(1).max(120),
  state: clientState,
  platform,
});

/** A phone sign-in in progress, sealed into its `state` so nothing is stored before sign-in. */
const pendingLogin = z.strictObject({
  challenge: z.string(),
  clientState: z.string(),
  platform: z.enum(['ios', 'android', 'web']),
  /** The web app's origin, for `web`. */
  webApp: z.string().optional(),
  screenHint: z.enum(['sign-in', 'sign-up']),
  /** When it lapses, in milliseconds. */
  until: z.number(),
});
type PendingLogin = z.infer<typeof pendingLogin>;

interface PendingExchange {
  challenge: string;
  userId: Id<'user'>;
  /** For another server's web app, whose session is short (D152). */
  web?: true;
}
/** Signs the browser's own session out, for the answer to carry. */
async function signOutBrowser(auth: EmbassyAuth, c: Context): Promise<string[]> {
  try {
    const ended = await auth.sessions.signOut(c.req.raw.headers);
    return ended.headers.getSetCookie();
  } catch {
    return [];
  }
}

/** Adds `cookies`, except one the response sets itself, such as a provider sign-in's state. */
function withCookies(response: Response, cookies: string[]): Response {
  const nameOf = (cookie: string) => cookie.slice(0, cookie.indexOf('='));
  const own = new Set(response.headers.getSetCookie().map(nameOf));
  for (const cookie of cookies)
    if (!own.has(nameOf(cookie))) response.headers.append('set-cookie', cookie);
  response.headers.set('cache-control', 'no-store');
  return response;
}

export const mobileRoutes: RouteModule = (app, s) => {
  const { auth, publicUrl, oidc, pushDevices, links, clients, keyring } = s;
  const logins = keyring.vault.box(SEALED.mobileLogin, pendingLogin);
  const nonces = keyring.vault.box(SEALED.appleNonce, appleNonce);
  /** The sign-in a `state` carries, or null for one that is not this server's or has lapsed. */
  const pendingOf = async (state: string | undefined): Promise<PendingLogin | null> => {
    if (!state) return null;
    try {
      const pending = await logins.open(state, undefined);
      return pending.until > Date.now() ? pending : null;
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
  };
  const login = s.path(links.login());
  /** Whether the sign-in page offers the OpenID Connect provider, which then needs the hints. */
  const offersProvider = Boolean(oidc);
  /** The provider that is the only way to sign in (D62, D190), or null. */
  const only = onlyProvider(s);
  /**
   * Sends the browser straight to the provider when it is the only way to
   * sign in; null leaves the choice to the sign-in page.
   */
  const startProvider = async (c: Context, hints: ProviderHints) =>
    only
      ? startOidc(auth, c, s.log, {
          provider: only,
          callbackURL: MOBILE_RETURN,
          errorCallbackURL: `${login}?${new URLSearchParams({ next: MOBILE_RETURN, ...hints })}`,
          hints: { ...hints },
        })
      : null;
  const secure = publicUrl.startsWith('https:');
  const expired = (c: Context) => apiError(c, 401, 'expired_login_state', 'Authentication failed');

  /** A platform the deployment has an app on (D112), or the refusal. */
  const offered = (c: Context, platform: Platform) =>
    appOn(clients, platform)
      ? null
      : apiError(c, 422, 'unsupported_platform', `This server has no ${platform} app.`);

  /** A web app this server lets sign in, by its origin, or the refusal (D152). */
  const webAppOf = (c: Context, given: string | undefined) =>
    given !== undefined && clients.webApps.includes(given)
      ? given
      : apiError(c, 422, 'unsupported_platform', 'This server doesn’t let that web app sign in.');

  app.post('/auth/mobile/start', async (c) => {
    const body = await parseBody(c, startBody);
    const webApp = body.platform === 'web' ? webAppOf(c, body.web_app) : undefined;
    if (webApp instanceof Response) return webApp;
    const refused = body.platform === 'web' ? null : offered(c, body.platform);
    if (refused) return refused;
    // Sealed, not stored: anyone can start one. PKCE, not the state, protects the code.
    const state = await logins.seal(
      {
        challenge: body.challenge,
        clientState: body.state,
        platform: body.platform,
        ...(webApp ? { webApp } : {}),
        screenHint: body.screen_hint,
        until: Date.now() + PENDING_SECONDS * 1000,
      },
      undefined,
    );
    return c.json({
      authorization_url: `${publicUrl}/auth/mobile/authorize?${new URLSearchParams({ state })}`,
    });
  });

  /** The provider's hints for this sign-in: the app's `screen_hint`, and `max_age=0` on Android. */
  const hintsOf = (pending: PendingLogin): ProviderHints => ({
    screen_hint: pending.screenHint,
    ...(pending.platform === 'android' ? { max_age: '0' as const } : {}),
  });
  const loginCookie = {
    path: MOBILE_RETURN,
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    maxAge: PENDING_SECONDS,
  } as const;
  /** The sign-in page, which comes back to the return, with the provider's hints when it offers one. */
  const loginPage = (hints: Partial<ProviderHints>) =>
    `${login}?${new URLSearchParams({ next: MOBILE_RETURN, ...(offersProvider ? hints : {}) })}`;

  // The browser the app opened. Any page can open this link, so a sign-in
  // already in the browser is not ended here: the sign-in page asks the person
  // to continue as that account or use another (D137).
  app.get('/auth/mobile/authorize', async (c) => {
    const state = c.req.query('state') ?? '';
    const pending = await pendingOf(state);
    if (!pending) return expired(c);
    setCookie(c, LOGIN_COOKIE, state, loginCookie);
    const hints = hintsOf(pending);
    if (signedInOf(c)) {
      setCookie(c, CONFIRM_COOKIE, '1', loginCookie);
      return withCookies(c.redirect(loginPage(hints), 302), []);
    }
    deleteCookie(c, CONFIRM_COOKIE, { path: MOBILE_RETURN });
    const direct = await startProvider(c, hints);
    if (direct) return withCookies(direct, []);
    // The sign-in page passes the hints on if the person picks the provider there.
    return withCookies(c.redirect(loginPage(hints), 302), []);
  });

  /**
   * Hands the code back to the app. A sign-in made for the phone ends here;
   * one the browser already had, which the person chose to continue with, stays.
   * A web app's stays too: it is this browser's, and the next sign-in after the
   * tab closes is then one "Continue" (D152).
   */
  const handOver = async (c: Context, state: string, user: SignedIn, signOut: boolean) => {
    const pending = await pendingOf(state);
    deleteCookie(c, LOGIN_COOKIE, { path: MOBILE_RETURN });
    deleteCookie(c, CONFIRM_COOKIE, { path: MOBILE_RETURN });
    if (!pending) return expired(c);
    const code = randomToken();
    const web = pending.platform === 'web';
    await auth.sessions.hold(
      `mobile-exchange:${code}`,
      {
        challenge: pending.challenge,
        userId: user.userId,
        ...(web ? { web: true as const } : {}),
      } satisfies PendingExchange,
      EXCHANGE_SECONDS,
    );
    if (pending.platform === 'web') {
      if (!pending.webApp || !clients.webApps.includes(pending.webApp)) return expired(c);
      // `iss` names this server, so the web app can tell whose code it holds (RFC 9207).
      const back = `${pending.webApp}${WEB_APP_RETURN}?${new URLSearchParams({ code, state: pending.clientState, iss: publicUrl })}`;
      return withCookies(c.redirect(back, 303), []);
    }
    const ended = signOut ? await signOutBrowser(auth, c) : [];
    const phoneApp = appOn(clients, pending.platform);
    if (!phoneApp) return expired(c);
    const back = `${appCallback(phoneApp, 'auth')}?${new URLSearchParams({ code, state: pending.clientState })}`;
    return withCookies(c.redirect(back, 303), ended);
  };

  // Signed in: the code goes back to the app, and the browser is signed out.
  // A browser that was signed in before the app opened it is sent to the
  // sign-in page instead, whose "Continue" posts here.
  app.get(MOBILE_RETURN, async (c) => {
    const state = getCookie(c, LOGIN_COOKIE);
    if (!state) return expired(c);
    const user = signedInOf(c);
    if (!user || getCookie(c, CONFIRM_COOKIE)) return c.redirect(loginPage({}), 302);
    return handOver(c, state, user, true);
  });

  // The sign-in page's choice for a browser that was signed in already:
  // continue as that account, or sign out and sign in as another.
  app.use(MOBILE_RETURN, csrf({ origin: publicUrl }));
  app.post(MOBILE_RETURN, async (c) => {
    const state = getCookie(c, LOGIN_COOKIE);
    if (!state) return expired(c);
    const user = signedInOf(c);
    if (!user) return c.redirect(loginPage({}), 303);
    const form = confirmForm.safeParse(await c.req.parseBody().catch(() => null));
    if (!form.success)
      return apiError(c, 422, 'schema_validation_failed', 'Choose how to continue.');
    if (form.data.choice === 'continue') return handOver(c, state, user, false);
    const pending = await pendingOf(state);
    if (!pending) return expired(c);
    const ended = await signOutBrowser(auth, c);
    deleteCookie(c, CONFIRM_COOKIE, { path: MOBILE_RETURN });
    const again = loginPage({ ...hintsOf(pending), max_age: '0' });
    return withCookies(c.redirect(`${again}&signed_out=1`, 303), ended);
  });

  /** Whether the apps' own Sign in with Apple signs in here (D250). */
  const appleApps = Boolean(s.social.apple?.appIds?.length);
  const appleOff = (c: Context) =>
    apiError(
      c,
      404,
      'apple_sign_in_off',
      'This server doesn’t take Sign in with Apple from its apps.',
    );
  const appleFailed = (c: Context) =>
    apiError(c, 401, 'invalid_apple_sign_in', 'Sign in with Apple didn’t work. Try again.');

  // The nonce for an app's own Sign in with Apple (D250): sealed, not
  // stored, as a sign-in's state is, since anyone can ask for one. The app
  // gives Apple its SHA-256, and Apple puts that in the identity token.
  app.post('/auth/mobile/apple/start', async (c) => {
    const body = await parseBody(c, appleStartBody);
    if (!appleApps) return appleOff(c);
    const refused = offered(c, body.platform);
    if (refused) return refused;
    const nonce = await nonces.seal(
      {
        random: randomToken(),
        platform: body.platform,
        until: Date.now() + PENDING_SECONDS * 1000,
      },
      undefined,
    );
    return c.json({ nonce }, 200, { 'cache-control': 'no-store' });
  });

  // What the app's Sign in with Apple gave it, for a phone session (D250).
  // The nonce is this server's and fresh, the token Apple's for this app and
  // made with it, and Apple's code is exchanged before anyone signs in;
  // Apple takes each code once, so the same request cannot sign in twice.
  app.post('/auth/mobile/apple', async (c) => {
    const body = await parseBody(c, appleBody);
    if (!appleApps) return appleOff(c);
    const pending = await nonces.open(body.nonce, undefined).catch((error: unknown) => {
      if (error instanceof SealedValueError) return null;
      throw error;
    });
    if (!pending || pending.until <= Date.now() || pending.platform !== body.platform)
      return appleFailed(c);
    const result = await auth.sessions.signInWithApple({
      identityToken: body.identity_token,
      nonce: body.nonce,
      authorizationCode: body.authorization_code,
      name: { firstName: body.given_name, lastName: body.family_name },
    });
    if ('refused' in result) return apiError(c, result.status, result.refused, result.message);
    const token = await auth.sessions.createPhone(result.userId, c.req.header('user-agent') ?? '');
    return c.json({ session_token: token, expires_in: MOBILE_SESSION_SECONDS }, 200, {
      'cache-control': 'no-store',
    });
  });

  app.post('/auth/mobile/exchange', async (c) => {
    const body = await parseBody(c, exchangeBody);
    const pending = await auth.sessions.take<PendingExchange>(`mobile-exchange:${body.code}`);
    if (!pending || !sameText(await codeChallenge(body.verifier), pending.challenge))
      return apiError(c, 401, 'invalid_mobile_exchange', 'Authentication failed');
    const agent = c.req.header('user-agent') ?? '';
    const token = pending.web
      ? await auth.sessions.createWeb(pending.userId, agent)
      : await auth.sessions.createPhone(pending.userId, agent);
    const seconds = pending.web ? WEB_SESSION_SECONDS : MOBILE_SESSION_SECONDS;
    return c.json({ session_token: token, expires_in: seconds }, 200, {
      'cache-control': 'no-store',
    });
  });

  // The app forgets its token, and the push devices it registered go too.
  // The apps open `logout_url`, which here is the sign-in page, as the
  // session ends on this server alone.
  app.post('/auth/mobile/logout', async (c) => {
    const token = phoneSession(c.req.raw.headers, clients);
    if (!token || !signedInOf(c)) return unauthenticated(c);
    await pushDevices.signedOut(token);
    await auth.sessions.end(token);
    return c.json({ logout_url: links.login() }, 200, { 'cache-control': 'no-store' });
  });

  // Connecting an account from the app: the browser it opens is signed in as
  // nobody. The ticket only leads to the provider; the app saves the account
  // afterwards with its own session, so a ticket sent to someone else saves nothing.
  app.post('/auth/mobile/connections', requireUser(), async (c) => {
    const user = userOf(c);
    if (phoneSession(c.req.raw.headers, clients) === undefined)
      return apiError(c, 403, 'human_session_required', 'Authentication failed');
    const body = await parseBody(c, connectBody);
    const refused = offered(c, body.platform);
    if (refused) return refused;
    const started = await startProduct(s, user.userId, {
      slug: body.connector_slug,
      redirectUri: `${publicUrl}${APP_CALLBACK}`,
      extraScopes: [],
    });
    const ticket = randomToken();
    await auth.sessions.hold(
      `mobile-connect:${ticket}`,
      {
        url: started.authorization_url,
        state: body.state,
        platform: body.platform,
      } satisfies PendingConnect,
      PENDING_SECONDS,
    );
    return c.json({
      authorization_url: `${publicUrl}/auth/mobile/connections/open?${new URLSearchParams({ ticket })}`,
    });
  });

  app.get('/auth/mobile/connections/open', async (c) => {
    const pending = await auth.sessions.take<PendingConnect>(
      `mobile-connect:${c.req.query('ticket') ?? ''}`,
    );
    if (!pending) return apiError(c, 400, 'handshake_unknown', 'Authentication failed');
    const marker = (pending.platform === 'android' ? ANDROID_MARKER : '') + randomToken();
    await auth.sessions.hold(`mobile-connect-return:${marker}`, pending, PENDING_SECONDS);
    // Correlation only: no session or provider credential enters this browser.
    setCookie(c, CONNECT_COOKIE, marker, {
      path: '/',
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      maxAge: PENDING_SECONDS,
    });
    return c.redirect(pending.url, 302);
  });

  // The provider came back: the browser goes back to the app, which saves the
  // account with its own session. Without the cookie this is the web app's
  // own page.
  app.get(APP_CALLBACK, async (c, next) => {
    const marker = getCookie(c, CONNECT_COOKIE);
    if (!marker) return next();
    const pending = await auth.sessions.take<PendingConnect>(`mobile-connect-return:${marker}`);
    const platform = pending?.platform ?? (marker.startsWith(ANDROID_MARKER) ? 'android' : 'ios');
    const phoneApp = appOn(clients, platform) ?? clients.mobileApps[0];
    if (!phoneApp) return next();
    const params = new URLSearchParams({ error: 'handshake_unknown' });
    if (pending) {
      params.delete('error');
      params.set('app_state', pending.state);
      for (const [key, maximum] of [
        ['code', 4096],
        ['state', 512],
        ['session_uri', 4096],
        ['error', 120],
      ] as const) {
        const value = c.req.query(key);
        if (value && value.length <= maximum) params.set(key, value);
      }
    }
    deleteCookie(c, CONNECT_COOKIE, { path: '/' });
    const response = c.redirect(`${appCallback(phoneApp, 'connection')}?${params}`, 303);
    response.headers.set('referrer-policy', 'no-referrer');
    return withCookies(response, []);
  });
};

/** Compares two short texts in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

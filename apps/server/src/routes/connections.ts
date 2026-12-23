/**
 * An owner's connected accounts in the client API's shapes (`/v1/connections`,
 * contracts/openapi.json): listing, connecting one kind of
 * data from the app, renaming a device, disconnecting, removing, adding
 * an account to live permissions; and the setup guide's connect and the
 * provider's return (`/v1/connections/{connector}/start` and `/callback`).
 * See `../connections-api.ts`.
 */
import { ConnectorError, isWindowEnd, randomToken, windowBackwards } from '@embassys/connector-sdk';
import { AccessError, before, BUILT_IN, SERVICE_OFF_MESSAGE } from '@embassys/core';
import type { ConnectionAttempt, Permission, Id } from '@embassys/storage';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as z from 'zod';
import { ApiError, apiError } from '../api.ts';
import {
  APP_CALLBACK,
  connectionOut,
  deviceName,
  installId,
  nameInvalid,
  productId,
  productViews,
  startProduct,
  toolStateBody,
  checkAuto,
  type ProductView,
} from '../connections-api.ts';
import { parseBody, parseQuery } from '../errors.ts';
import { removeAccount } from '../remove-account.ts';
import {
  mobileConnecting,
  PENDING_SECONDS,
  providerReturnKey,
  type ProviderReturn,
} from '../mobile-auth.ts';
import { messagePage, render } from '../pages.ts';
import { signedInOf, userOf, type Env } from '../principal.ts';
import type { RouteModule } from '../services.ts';

/** Remembers, during a connect, that the setup wizard started it. */
const RETURN_COOKIE = 'embassy_return';

const listQuery = z.object({ include_revoked: z.enum(['true', 'false']).default('true') });
const connectionPatch = z.strictObject({
  label: z.string().nullish(),
  visible_on_profile: z.boolean().nullish(),
  // Embassy's own (D249): read by `windowOf`, so a bad one is `search_window_invalid`.
  search_window: z.unknown().optional(),
});

/**
 * A search window as the client API takes it (D249): `{from, to}`, each a
 * day, a period from today such as `-P6M` or `P1Y`, or null; null, or both
 * ends null, keeps to none. Undefined when it is not one.
 */
function windowOf(value: unknown): { from: string | null; to: string | null } | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { from, to, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) return undefined;
  const end = (v: unknown) => v === null || v === undefined || isWindowEnd(v);
  if (!end(from) || !end(to)) return undefined;
  const window = {
    from: (from as string | undefined) ?? null,
    to: (to as string | undefined) ?? null,
  };
  return window.from === null && window.to === null ? null : window;
}
const startBody = z.strictObject({
  connector_slug: z.string(),
  redirect_uri: z.string(),
  // The apps send the backend they were told; Embassy has one, its own.
  backend: z.enum(['composio', 'composio.sessions']).default('composio.sessions'),
  extra_scopes: z.array(z.string()).default([]),
});
const finishQuery = z.object({ session_uri: z.string().min(1).max(4096) });
/** An API key typed into the server's own page (D210); the connector in the body, its ID may hold `@` and `/`. */
const keyBody = z.strictObject({
  connector: z.string().min(1).max(100),
  key: z.string().trim().min(1).max(4096),
});
const addBody = z.strictObject({
  all: z.boolean().default(false),
  grant_ids: z.array(z.uuid()).max(100).default([]),
});

export const connectionRoutes: RouteModule = (app, s) => {
  const { connections, registry, contract, storage, off, publicUrl, permissions, auth, slugOf } = s;
  const { links, plugins } = s;
  const login = s.path(links.login());

  /** The signed-in owner's connection named in the path, or the client API's 404. */
  async function named(c: Context<Env>) {
    const user = userOf(c);
    const views = await productViews(s, user.userId);
    const view = views.find((v) => v.id === c.req.param('id'));
    if (!view) throw new ApiError(404, 'connection_not_found', 'no such connection');
    return { user: { id: user.userId }, view, views };
  }

  /** The capabilities that read or write this kind of data on this connector. */
  function capabilitiesOf(view: ProductView) {
    return (
      registry
        .definitions()
        .find((d) => d.id === view.connection.connector)
        ?.capabilities.filter((c) => c.kind === view.product.kind) ?? []
    );
  }

  /**
   * Where the owner removes the app's access at a provider that cannot revoke
   * it, for a disconnect's or a removal's answer; nothing for any other.
   */
  function accessPagesOf(connector: string) {
    const auth = registry.definitions().find((d) => d.id === connector)?.auth;
    const pages = auth?.type === 'oauth2' ? auth.accessPages : undefined;
    return pages?.length ? { provider_access_pages: pages } : {};
  }

  /** The owner's live permissions for someone else that could also cover this account. */
  async function candidates(ownerId: Id<'user'>, view: ProductView, now: Date) {
    const capabilities = new Set(capabilitiesOf(view).map((c) => c.id));
    return (await storage.as(ownerId).permissions.list('owner'))
      .filter(
        (p) =>
          p.status === 'approved' &&
          (!p.validUntil || p.validUntil > now) &&
          !(p.once && p.uses > 0) &&
          p.holderId !== ownerId &&
          capabilities.has(p.capability) &&
          !p.connectionIds.includes(view.connection.id),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async function candidateOut(permission: Permission, views: ProductView[]) {
    const holder = await permissions.person(permission.holderId);
    const capability = registry.capabilities().get(permission.capability);
    const labels = permission.connectionIds.flatMap((id) => {
      const row = views.find((v) => v.connection.id === id)?.connection;
      return row ? [row.label] : [];
    });
    return {
      grant_id: permission.id,
      template_name: contract.namesIn(permission.capability).templateName,
      effect: capability?.effect === 'write' ? 'mutation' : 'read',
      purpose: permission.purpose,
      requester: {
        id: permission.holderId,
        handle: holder?.username ?? '',
        display_name: holder?.name || holder?.username || '',
      },
      accounts: [...new Set(labels)],
      valid_until: permission.validUntil?.toISOString() ?? null,
    };
  }

  app.get('/v1/connections', async (c) => {
    const user = userOf(c);
    const query = parseQuery(c, listQuery);
    const views = (await productViews(s, user.userId))
      .filter((v) => query.include_revoked === 'true' || v.product.status === 'connected')
      .sort((a, b) => b.product.createdAt.getTime() - a.product.createdAt.getTime());
    const settings = await storage.as(user.userId).permissions.toolSettings();
    return c.json(
      views.map((view) => connectionOut(view, off, installId(c), settings, s.value.autoApproval)),
    );
  });

  // Connecting one kind of data from the app.
  app.post('/v1/connections/start', async (c) => {
    const user = userOf(c);
    const body = await parseBody(c, startBody);
    return c.json(
      await startProduct(s, user.userId, {
        slug: body.connector_slug,
        redirectUri: body.redirect_uri,
        extraScopes: body.extra_scopes,
      }),
    );
  });

  // Connecting an account with an API key its owner made at the provider
  // (D210): the provider names the account with the key, which is then sealed.
  app.post('/v1/connections/key', async (c) => {
    const user = userOf(c);
    const body = await parseBody(c, keyBody);
    if (!s.mayConnect(user.userId, body.connector)) throw new ApiError(404, 'not_found');
    try {
      const done = await connections.connectKey(user.userId, body.connector, body.key);
      await permissions.joinOwn(user.userId, done.connection.id);
      return c.json({ id: await productId(s, done), label: done.connection.label });
    } catch (failure) {
      if (failure instanceof AccessError || failure instanceof ConnectorError)
        throw new ApiError(422, failure.reason);
      throw failure;
    }
  });

  /**
   * Saves a phone app's connect that the provider sent back to a browser,
   * once, and only for the owner who started it; answers its id.
   */
  async function finishFromPhone(ownerId: Id<'user'>, held: ProviderReturn): Promise<string> {
    let attempt: ConnectionAttempt;
    try {
      attempt = await connections.take(ownerId, held.connector, held.state);
    } catch (failure) {
      if (failure instanceof AccessError) throw new ApiError(422, 'handshake_unknown');
      throw failure;
    }
    try {
      const done = await connections.finish(attempt, held.code);
      // The account joins the person's own permissions it can serve.
      await permissions.joinOwn(ownerId, done.connection.id);
      return await productId(s, done);
    } catch (failure) {
      if (failure instanceof AccessError || failure instanceof ConnectorError)
        throw new ApiError(422, failure.reason);
      throw failure;
    }
  }

  // The app's callback page finishes here. From a phone app's browser the
  // provider's return is saved now, with the app's own session; from Embassy's
  // own pages it was saved when the provider came back, so this only answers
  // it, to its owner.
  app.get('/v1/connections/composio/callback', async (c) => {
    const user = userOf(c);
    const query = parseQuery(c, finishQuery);
    const held = await auth.sessions.take<ProviderReturn>(providerReturnKey(query.session_uri));
    const id = held ? await finishFromPhone(user.userId, held) : query.session_uri;
    const views = await productViews(s, user.userId);
    const view = views.find((v) => v.id === id);
    if (!view) return apiError(c, 422, 'handshake_unknown', 'handshake_unknown');
    return c.json(
      connectionOut(
        view,
        off,
        null,
        await storage.as(user.userId).permissions.toolSettings(),
        s.value.autoApproval,
      ),
    );
  });

  app.patch('/v1/connections/:id', async (c) => {
    const { view, user } = await named(c);
    const body = await parseBody(c, connectionPatch);
    // Only a device has a name its owner chose; every other is named by its provider.
    if (body.label != null) {
      if (!view.device)
        return apiError(c, 422, 'label_not_editable', 'only a device can be renamed');
      const name = deviceName(body.label);
      if (!name) return nameInvalid(c);
      const renamed = await connections.renameDevice(user.id, view.connection.id, name);
      if (renamed) view.connection = renamed;
    }
    let window: { from: string | null; to: string | null } | null | undefined;
    if (body.search_window !== undefined) {
      if (!view.windowField)
        return apiError(
          c,
          422,
          'search_window_not_supported',
          "this connection's reads cannot keep to a time",
        );
      window = windowOf(body.search_window);
      if (window === undefined)
        return apiError(
          c,
          422,
          'search_window_invalid',
          'from and to are each a day (YYYY-MM-DD), a period from today such as -P6M or P1Y, or null',
        );
      if (window && windowBackwards(window, new Date()))
        return apiError(c, 422, 'search_window_invalid', 'the window ends before it starts');
    }
    const change = {
      ...(body.visible_on_profile == null ? {} : { visibleOnProfile: body.visible_on_profile }),
      ...(window === undefined ? {} : { searchWindow: window }),
    };
    const product = Object.keys(change).length
      ? await storage
          .as(user.id)
          .connections.updateProduct(view.connection.id, view.product.kind, change, new Date())
      : view.product;
    if (!product) return apiError(c, 404, 'connection_not_found', 'no such connection');
    const settings = await storage.as(user.id).permissions.toolSettings();
    return c.json(
      connectionOut({ ...view, product }, off, installId(c), settings, s.value.autoApproval),
    );
  });

  // What all the owner's agents may do with one tool on this kind of data
  // on this account (D263). Null is what the apps before D289 send for the
  // built-in default of their time, Allowed for a read and Ask each time for
  // a write, so it stands for that; the built-in default itself, Ask each
  // time, is kept as no setting.
  app.put('/v1/connections/:id/tools/:tool', async (c) => {
    const { view, user } = await named(c);
    const body = await parseBody(c, toolStateBody);
    const tool = view.tools.find((t) => t.id === c.req.param('tool'));
    if (!tool) return apiError(c, 404, 'tool_not_found', 'no such tool on this connection');
    checkAuto(body.state, tool, s.value.autoApproval);
    const state = body.state ?? before(tool.effect);
    const mine = storage.as(user.id).permissions;
    await mine.setToolSetting(
      null,
      view.connection.id,
      tool.id,
      state === BUILT_IN ? null : state,
      new Date(),
    );
    return c.json(
      connectionOut(view, off, installId(c), await mine.toolSettings(), s.value.autoApproval),
    );
  });

  // Disconnect: the permissions stay and pause until the owner connects it again.
  app.delete('/v1/connections/:id', async (c) => {
    const { view, user } = await named(c);
    const done = await connections.disconnect(user.id, view.connection.id, view.product.kind);
    if (!done) return apiError(c, 404, 'connection_not_found', 'no such connection');
    return c.json({
      status: 'revoked',
      grants_revoked: 0,
      remote_deleted: done.revoked,
      provider_revoked: done.revoked,
      cleanup_pending: false,
      ...(done.revoked ? {} : accessPagesOf(view.connection.connector)),
    });
  });

  // Remove: a permission that also covers other accounts drops this one, any
  // other permission or share link using it ends, and the account goes once
  // nothing is left on it.
  app.post('/v1/connections/:id/remove', async (c) => {
    const { view, user } = await named(c);
    const removed = await removeAccount(s, user.id, view);
    if (!removed) return apiError(c, 404, 'connection_not_found', 'no such connection');
    const { revoked, narrowed, done } = removed;
    return c.json({
      status: 'removed',
      grants_revoked: revoked.length,
      grants_narrowed: narrowed.length,
      remote_deleted: done.deleted,
      provider_revoked: done.deleted,
      ...accessPagesOf(view.connection.connector),
    });
  });

  app.get('/v1/connections/:id/permissions', async (c) => {
    const { view, user, views } = await named(c);
    const offered = await candidates(user.id, view, new Date());
    return c.json(await Promise.all(offered.map((p) => candidateOut(p, views))));
  });

  app.post('/v1/connections/:id/permissions', async (c) => {
    const { view, user } = await named(c);
    const body = await parseBody(c, addBody, {});
    const now = new Date();
    const offered = (await candidates(user.id, view, now)).map((p) => p.id);
    const chosen = body.all
      ? offered
      : [...new Set(body.grant_ids)].map((id) => offered.find((own) => own === id));
    if (!chosen.every((id): id is Id<'permission'> => id !== undefined))
      return apiError(
        c,
        422,
        'permission_not_eligible',
        'one of these permissions cannot take this account; refresh and try again',
      );
    const added: Id<'permission'>[] = [];
    const mine = storage.as(user.id);
    for (const id of chosen)
      if (await mine.permissions.addConnection(id, view.connection.id, now)) added.push(id);
    return c.json({ added, count: added.length });
  });

  // The setup guide's connect: every kind of data on the account at once.
  app.post('/v1/connections/:connector/start', async (c) => {
    const user = signedInOf(c);
    if (!user) return c.redirect(login);
    const connector = c.req.param('connector');
    const configured = registry.get(connector);
    // A private custom connector is its developer's alone (D208).
    if (!configured || !s.mayConnect(user.userId, connector))
      return apiError(c, 404, 'unknown_connector');
    // This door connects every kind of data the admin has not turned off.
    if (configured.definition.kinds.every((kind) => off.has(slugOf(connector, kind))))
      return render(c, messagePage('Turned off', SERVICE_OFF_MESSAGE, s.brand, s.brandNamed), 503);
    // The setup guide asks with JSON and follows the answer itself: its page's
    // CSP (`form-action 'self'`) would stop a form being
    // redirected to the provider.
    const json = c.req.header('content-type')?.startsWith('application/json') ?? false;
    const body: Record<string, unknown> = json
      ? ((await c.req.json().catch(() => ({}))) ?? {})
      : await c.req.parseBody();
    // The setup wizard's own check comes back to the wizard instead of the app's connections.
    if (body.return === 'setup' && user.role === 'admin')
      setCookie(c, RETURN_COOKIE, connector, {
        path: '/v1/connections',
        httpOnly: true,
        secure: publicUrl.startsWith('https:'),
        sameSite: 'Lax',
        maxAge: 600,
      });
    const url = await connections.start(user.userId, connector);
    return json ? c.json({ authorization_url: url }) : c.redirect(url, 303);
  });

  // The provider's return.
  app.get('/v1/connections/:connector/callback', async (c) => {
    const connector = c.req.param('connector');
    // A private custom connector is its developer's alone (D208), here as at its start.
    const caller = signedInOf(c);
    if (caller && !s.mayConnect(caller.userId, connector))
      return apiError(c, 404, 'unknown_connector');
    // Started from a phone app: anyone can be sent the link that opened this
    // browser, so nothing is saved here. The return is kept for the app, which
    // finishes it with its own session (`/v1/connections/composio/callback`).
    if (await mobileConnecting(c, auth)) {
      const { state, code, error } = c.req.query();
      const toApp = (params: Record<string, string>) =>
        c.redirect(`${publicUrl}${APP_CALLBACK}?${new URLSearchParams(params)}`);
      if (!state || !code || code.length > 4096 || error)
        return toApp({ error: /^[a-z_]{1,80}$/.test(error ?? '') ? error! : 'access_denied' });
      const handle = randomToken();
      await auth.sessions.hold(
        providerReturnKey(handle),
        { connector, state, code } satisfies ProviderReturn,
        PENDING_SECONDS,
      );
      return toApp({ session_uri: handle });
    }
    const signedIn = signedInOf(c);
    const user = signedIn ? { id: signedIn.userId, isAdmin: signedIn.role === 'admin' } : null;
    if (!user) return c.redirect(login);
    const toSetup = user.isAdmin && getCookie(c, RETURN_COOKIE) === connector;
    deleteCookie(c, RETURN_COOKIE, { path: '/v1/connections' });
    // Back to the setup guide's check; started anywhere else, a refusal is shown here.
    const back = (key: 'connected' | 'error', text: string, redo?: string) =>
      toSetup
        ? c.redirect(
            `${s.path(links.admin())}/${encodeURIComponent(connector)}?${key}=${encodeURIComponent(text)}${redo ? `&redo=${encodeURIComponent(redo)}` : ''}#${redo ? `step-${redo}` : 'check'}`,
          )
        : render(c, messagePage('Not connected', text, s.brand, s.brandNamed), 400);
    const { state, code, error } = c.req.query();
    if (!state) return back('error', 'Connecting was cancelled.');
    let attempt: ConnectionAttempt;
    try {
      attempt = await connections.take(user.id, connector, state);
    } catch (failure) {
      if (!(failure instanceof AccessError)) throw failure;
      return back(
        'error',
        error || !code ? 'Connecting was cancelled.' : `Connecting failed (${failure.reason}).`,
      );
    }
    // Started from the app: the browser goes back to it, which finishes there.
    const returnTo = attempt.returnTo;
    const toApp = (params: Record<string, string>) =>
      c.redirect(`${returnTo}?${new URLSearchParams(params)}`);
    if (error || !code)
      return returnTo
        ? toApp({ error: /^[a-z_]{1,80}$/.test(error ?? '') ? error! : 'access_denied' })
        : back('error', 'Connecting was cancelled.');
    try {
      const done = await connections.finish(attempt, code);
      // The account joins the person's own permissions it can serve.
      await permissions.joinOwn(user.id, done.connection.id);
      if (returnTo) return toApp({ session_uri: await productId(s, done) });
    } catch (failure) {
      if (failure instanceof AccessError || failure instanceof ConnectorError) {
        if (returnTo) return toApp({ error: failure.reason });
        const diagnosis = plugins.get(connector)?.setupGuide?.diagnose?.(failure);
        const text =
          diagnosis?.message ??
          (failure.reason === 'consent_incomplete' && failure.detail
            ? failure.detail
            : `Connecting failed (${failure.reason}).`);
        return back('error', text, toSetup ? diagnosis?.step : undefined);
      }
      throw failure;
    }
    return toSetup
      ? back('connected', 'Connected. Now check the connection.')
      : c.redirect(s.path(links.connections()));
  });
};

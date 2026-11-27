/**
 * Grants in the client API (`/v1/grants`, contracts/openapi.json):
 * listing and one for either party, revoking, the owner choosing the
 * accounts or giving less, the holder asking for longer and setting each of
 * their assistants on it, and where one assistant is limited
 * (`/v1/credentials/{id}/limits`).
 */
import { extendable } from '@embassys/core';
import * as z from 'zod';
import type { Id } from '@embassys/storage';
import { ApiError, apiError, idOr, pageLimit, traceId } from '../api.ts';
import { envoyTemplate } from '../catalog.ts';
import { termsInput } from '../client-contract.ts';
import { productViews } from '../connections-api.ts';
import { assistantsOf } from '../credentials.ts';
import { parseBody, parseQuery } from '../errors.ts';
import { grantStatus, isRequest, sharedFields, userBrief } from '../permission-api.ts';
import { Presenter } from '../presenter.ts';
import { userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';

/** A grant the person is a party to, or a 404. */
async function visibleGrant({ permissions }: Services, userId: Id<'user'>, raw: string) {
  const id = idOr('permission', raw, 404, 'grant_not_found', 'no such grant');
  const view = await permissions.get(userId, id);
  if (!view || isRequest(view.permission))
    throw new ApiError(404, 'grant_not_found', 'no such grant');
  return view.permission;
}

/** One of the person's assistants by the id the API knows it by, or a 404. */
async function ownAssistant({ auth, storage }: Services, userId: Id<'user'>, id: string) {
  // By the id of any of its registrations (D239).
  const found = (await assistantsOf(auth, storage, userId)).find((a) =>
    a.credentialIds.includes(id),
  );
  if (!found) throw new ApiError(404, 'credential_not_found', 'no such assistant');
  return found;
}

export const grantRoutes: RouteModule = (app, s) => {
  const { permissions, registry, contract, connections, storage, access } = s;

  const grantQuery = z.object({
    role: z.enum(['owner', 'requester']).default('requester'),
    status: z.enum(['active', 'suspended', 'revoked', 'expired']).optional(),
  });
  app.get('/v1/grants', async (c) => {
    const userId = userOf(c).userId;
    const { role, status } = parseQuery(c, grantQuery);
    const limit = pageLimit(c.req.query('limit'), 25, 100);
    const shape = new Presenter(s, userId);
    const { given, received } = await permissions.list(userId);
    const page = (role === 'owner' ? given : received)
      .map((view) => view.permission)
      .filter((p) => !isRequest(p) && (!status || grantStatus(p, shape.now) === status))
      .slice(0, limit);
    return c.json(await Promise.all(page.map((p) => shape.grant(p))));
  });
  app.get('/v1/grants/:id', async (c) => {
    const userId = userOf(c).userId;
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    return c.json(await new Presenter(s, userId).grant(grant));
  });
  // The client API's `RevokeIn`: the reason is kept with the permission, and both people see it.
  const revokeBody = z.strictObject({ reason: z.string().max(280).nullish() });
  app.post('/v1/grants/:id/revoke', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, revokeBody, {});
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    const { id } = grant;
    const status = grantStatus(grant, new Date());
    // Revoking twice answers as the first did, so a retry never looks live.
    if (status === 'expired')
      return apiError(c, 409, 'grant_expired', 'this grant has already expired');
    if (status !== 'revoked') {
      await permissions.revoke(userId, id, body.reason);
    }
    return c.json(await new Presenter(s, userId).grant(await visibleGrant(s, userId, id)));
  });
  // The owner stops sharing without anyone being told (D141): to the holder it
  // ended as one that ran out does, with no reason, push, email or event.
  app.post('/v1/grants/:id/end-quietly', async (c) => {
    const userId = userOf(c).userId;
    await parseBody(c, z.strictObject({}), {});
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    // The holder can see this permission, so a 404 would be a lie.
    if (grant.ownerId !== userId)
      return apiError(c, 403, 'grant_not_editable', 'only the owner can change this');
    if (grant.holderId === userId)
      return apiError(c, 422, 'grant_not_editable', 'your own assistants’ use ends with revoke');
    if (grantStatus(grant, new Date()) === 'expired')
      return apiError(c, 409, 'grant_expired', 'this grant has already expired');
    const ended = await permissions.endQuietly(userId, grant.id);
    return c.json(await new Presenter(s, userId).grant(ended));
  });
  // The client API's `AccountsIn`: the owner changes which of their accounts a live
  // grant covers. Removing applies at once; one account always remains.
  const accountsBody = z.strictObject({ connection_ids: z.array(z.string()).max(10) });
  app.put('/v1/grants/:id/accounts', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, accountsBody, {});
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    const { id } = grant;
    if (grant.ownerId !== userId) return apiError(c, 404, 'grant_not_found', 'no such grant');
    if (grant.holderId === userId)
      return apiError(
        c,
        422,
        'own_agent_accounts_follow_settings',
        "your own permissions cover every account of their type; choose the accounts each assistant may use on the permission's assistants",
      );
    const ended = () => apiError(c, 409, 'permission_inactive', 'this permission has ended');
    if (grantStatus(grant, new Date()) !== 'active') return ended();
    if (!body.connection_ids.length)
      return apiError(
        c,
        422,
        'account_choice_required',
        'a permission covers at least one account; end it instead',
      );
    // Each account as the connection the Embassys apps show for this kind of data.
    const kind = registry.capabilities().get(grant.capability)?.kind;
    const views = await productViews(s, userId);
    const serving = await connections.serving(userId, grant.capability, {
      includeInactive: true,
    });
    const chosen = [
      ...new Set(
        body.connection_ids.map(
          (id) =>
            views.find((v) => v.id === id && v.product.kind === kind)?.connection.id ??
            serving.find((s) => s.id === id)?.id,
        ),
      ),
    ];
    if (!chosen.every((account): account is Id<'connection'> => account !== undefined))
      return apiError(
        c,
        404,
        'connector_not_found',
        'no such connector, or it cannot serve this request',
      );
    // The audit event, only when the accounts change, naming them as the
    // apps do, written with the change.
    const named = (accounts: Id<'connection'>[]) =>
      accounts.map(
        (account) =>
          views.find((v) => v.connection.id === account && v.product.kind === kind)?.id ?? account,
      );
    const after = [...new Set(chosen)];
    const differs =
      grant.connectionIds.length !== after.length ||
      grant.connectionIds.some((account) => !after.includes(account));
    const at = new Date();
    const changed = differs
      ? ((
          await access.events.change(
            storage,
            (tx) => [tx.permissions.setConnections(id, userId, chosen, at)],
            {
              type: 'permission.accounts_changed',
              permissionId: id,
              actor: userId,
              before: { connector_ids: named(grant.connectionIds) },
              after: { connector_ids: named(after) },
              traceId: traceId(c),
            },
          )
        )?.[0] ?? null)
      : await storage.as(userId).permissions.setConnections(id, chosen, at);
    if (!changed) return ended();
    // What waits for a check on an account it no longer covers expires.
    await permissions.dropped(
      grant,
      grant.connectionIds.filter((account) => !changed.connectionIds.includes(account)),
    );
    return c.json(await new Presenter(s, userId).grant(changed));
  });
  // The client API's `GrantChangeIn`: the owner makes a
  // live permission less: fewer parts, an earlier end, or a check on each
  // result (a read's; each write is confirmed already).
  const changeBody = z.strictObject({
    returned_fields: z.array(z.string()).max(100).nullish(),
    valid_until: z
      .union([z.iso.datetime({ offset: true }), z.iso.datetime({ local: true })])
      .nullish(),
    review: z.boolean().nullish(),
  });
  app.patch('/v1/grants/:id', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, changeBody, {});
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    const { id } = grant;
    // The holder can see this permission, so a 404 would be a lie.
    if (grant.ownerId !== userId)
      return apiError(c, 403, 'grant_not_editable', 'only the owner can change this');
    const now = new Date();
    const ended = () => apiError(c, 409, 'grant_not_editable', 'this permission has ended');
    if (grantStatus(grant, now) !== 'active') return ended();
    const { returned_fields, valid_until, review } = body;
    let fewer: { before: string[]; after: string[] } | null = null;
    if (returned_fields != null) {
      if (registry.capabilities().get(grant.capability)?.effect === 'write')
        return apiError(c, 422, 'fields_not_narrowable', "an action's parts are its receipt");
      const current = sharedFields(
        contract.namesIn(grant.capability, null, termsInput(grant.terms)),
        grant.terms,
      );
      const kept = current.filter((field) => returned_fields.includes(field));
      if (
        returned_fields.length === 0 ||
        !returned_fields.every((field) => current.includes(field)) ||
        kept.length === current.length
      )
        return apiError(
          c,
          422,
          'fields_not_narrower',
          'choose fewer of the parts it shares, and at least one',
        );
      fewer = { before: current, after: kept };
    }
    let until: Date | null = null;
    if (valid_until != null) {
      if (!z.iso.datetime({ offset: true }).safeParse(valid_until).success)
        return apiError(c, 422, 'timezone_required', 'give the end with its time zone');
      until = new Date(valid_until);
      if (until <= now || (grant.validUntil && until >= grant.validUntil))
        return apiError(
          c,
          422,
          'end_not_sooner',
          'choose an end after now and before its current end',
        );
    }
    if (review != null) {
      if (review !== true || grant.terms.before_release === true)
        return apiError(c, 422, 'review_not_available', 'you already approve each one');
      const covered = (
        await connections.serving(userId, grant.capability, { includeInactive: true })
      ).filter((s) => grant.connectionIds.includes(s.id));
      if (
        !permissions.canCheckEach(
          grant.capability,
          covered.map((s) => s.connector),
        )
      )
        return apiError(
          c,
          422,
          'review_not_available',
          'checking each result first is not available on these accounts',
        );
    }
    if (!fewer && !until && !review) return c.json(await new Presenter(s, userId).grant(grant));
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (fewer) {
      before.returned_fields = fewer.before;
      after.returned_fields = fewer.after;
    }
    if (until) {
      before.valid_until = grant.validUntil?.toISOString() ?? null;
      after.valid_until = until.toISOString();
    }
    if (review) {
      before.review = false;
      after.review = true;
    }
    // Every change asked for, and the audit event for giving less with what
    // was before and after, together: one that no longer applies makes none.
    const done = await access.events.change(
      storage,
      (tx) => [
        ...(fewer ? [tx.permissions.shareFewer(id, userId, fewer.after, now)] : []),
        ...(until ? [tx.permissions.endSooner(id, userId, until, now)] : []),
        ...(review ? [tx.permissions.checkEach(id, userId, now)] : []),
      ],
      {
        type: 'permission.narrowed',
        permissionId: id,
        actor: userId,
        before,
        after,
        traceId: traceId(c),
      },
    );
    const changed = done?.at(-1);
    if (!changed) return ended();
    // Held results were prepared with the old parts: none may be released.
    if (fewer) await storage.system.executions.expireHeld(id, null, now);
    return c.json(await new Presenter(s, userId).grant(changed));
  });
  // The client API's `ExtendIn`: the holder asks for the same permission for longer,
  // a new request that replaces this permission once the owner approves it.
  const extendBody = z.strictObject({ validity_days: z.int().min(1).max(3650) });
  app.post('/v1/grants/:id/extend', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, extendBody, {});
    const id = idOr('permission', c.req.param('id'), 404, 'grant_not_found', 'no such grant');
    const view = await permissions.get(userId, id);
    if (!view || view.permission.status === 'pending')
      return apiError(c, 404, 'grant_not_found', 'no such grant');
    const grant = view.permission;
    const now = new Date();
    const capability = registry.capabilities().get(grant.capability);
    if (grant.holderId !== userId || !capability || !extendable(grant, capability, now))
      return apiError(
        c,
        409,
        'grant_not_extendable',
        'only the holder of a live permission with an end can ask for longer',
      );
    const waiting = (await permissions.extensions(userId)).get(grant.id);
    if (waiting)
      return apiError(
        c,
        409,
        'extension_pending',
        'you already asked for longer; the request is waiting',
        { request_id: waiting },
      );
    const names = contract.namesIn(grant.capability, null, termsInput(grant.terms));
    const most = Math.min(
      envoyTemplate(names.templateRef)?.max_validity_days ?? 3650,
      capability.approval.maxDays ?? 3650,
    );
    if (body.validity_days > most)
      return apiError(c, 422, 'validity_too_long', `this template allows at most ${most} days`, {
        max_validity_days: most,
      });
    const request = await permissions.extend(
      userId,
      id,
      new Date(now.getTime() + body.validity_days * 86_400_000),
    );
    return c.json(await new Presenter(s, userId).request(request), 201);
  });
  // The client API's `AssistantStateIn`, kept for older apps (D187): the holder
  // sets one of their assistants to Allowed, Ask me or Blocked on someone
  // else's permission, which sets it on that person and kind of data.
  const assistantBody = z.strictObject({
    state: z.enum(['allowed', 'ask', 'blocked']),
    connection_ids: z.array(z.uuid()).min(1).max(10).nullish(),
  });
  app.put('/v1/grants/:id/assistants/:credential', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, assistantBody, {});
    const grant = await visibleGrant(s, userId, c.req.param('id'));
    if (grant.holderId !== userId) return apiError(c, 404, 'grant_not_found', 'no such grant');
    const assistant = await ownAssistant(s, userId, c.req.param('credential'));
    // Your own agents are set on your own data per account and kind of data
    // (D187), under every own permission at once, not on one of them.
    if (grant.ownerId === grant.holderId)
      return apiError(
        c,
        422,
        'own_agent_access_per_resource',
        'your own agents are set per account and kind of data, for every own permission at once: ' +
          `PUT /v1/credentials/${assistant.credentialId}/data-access/own/{connection_id}/{kind}`,
        { data_access: `/v1/credentials/${assistant.credentialId}/data-access` },
      );
    // Accounts were chosen only on one's own data; on someone else's
    // permission the holder does not see the owner's accounts.
    if (body.connection_ids)
      return apiError(
        c,
        422,
        'assistant_accounts_invalid',
        "accounts are not chosen on someone else's permission",
      );
    // Kept for older apps (D187): setting an agent on one permission sets it
    // on everything that person shares of the same kind of data, now and later.
    const kind = registry.capabilities().get(grant.capability)?.kind;
    if (!kind) return apiError(c, 404, 'grant_not_found', 'no such grant');
    // Every install of a local agent at once (D239).
    for (const id of assistant.settingClientIds)
      await storage
        .as(userId)
        .permissions.setSharedAccess(id, grant.ownerId, kind, body.state, new Date());
    return c.json(await new Presenter(s, userId).grant(grant));
  });
  // Where one assistant is limited: each live permission its person holds
  // with it set to Ask me or Blocked, or allowed on some accounts only,
  // newest first (the client API's `LimitOut`).
  app.get('/v1/credentials/:id/limits', async (c) => {
    const userId = userOf(c).userId;
    const assistant = await ownAssistant(s, userId, c.req.param('id'));
    const now = new Date();
    const held = (await permissions.list(userId)).received
      .map((view) => view.permission)
      .filter((p) => !isRequest(p) && grantStatus(p, now) === 'active');
    // What its settings come to on each (D187): per account on your own
    // data, per person and kind of data on someone else's.
    const limits = new Map<string, { state: string; connectionIds: Id<'connection'>[] | null }>();
    for (const p of held) {
      const limit = (await permissions.limitsOn(p, [assistant.clientId])).get(assistant.clientId);
      if (limit) limits.set(p.id, limit);
    }
    const limited = held
      .filter((p) => limits.has(p.id))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return c.json(
      await Promise.all(
        limited.map(async (p) => {
          const limit = limits.get(p.id)!;
          const names = contract.namesIn(p.capability, null, termsInput(p.terms));
          // Accounts are chosen only on the holder's own data, by their labels.
          const accounts = limit.connectionIds
            ? (await connections.list(userId))
                .filter((a) => limit.connectionIds!.includes(a.id))
                .map((a) => a.label)
            : null;
          return {
            grant_id: p.id,
            state: limit.state,
            accounts,
            owner: userBrief(await permissions.person(p.ownerId), p.ownerId),
            template_ref: names.templateRef,
            template_name: names.templateName,
            connector_slug: names.connectorSlug,
          };
        }),
      ),
    );
  });
};

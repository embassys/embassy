/**
 * Requests in the client API (`/v1/requests`, contracts/openapi.json), for
 * the signed-in person on either side: listing,
 * one, the owner's preview, approving with the owner's choices (checked by
 * `Permissions.checkApproval`), denying and withdrawing. The pages use it too.
 * Old links to a request (`/requests/:id`) lead to it in the app.
 */
import { AccessError } from '@embassys/core';
import { parseId, type Id, type Permission } from '@embassys/storage';
import * as z from 'zod';
import {
  ApiError,
  apiError,
  decodeCursor,
  encodeCursor,
  idOr,
  pageHeaders,
  pageLimit,
} from '../api.ts';
import { termsInput } from '../client-contract.ts';
import { productViews } from '../connections-api.ts';
import { parseBody, parseQuery, refusals, type Refusals } from '../errors.ts';
import { fileResponse } from './reviews.ts';
import { approvedFields, grantStatus, isRequest, requestStatus } from '../permission-api.ts';
import { Presenter } from '../presenter.ts';
import { signedInOf, userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';

const requestQuery = z.object({
  role: z.enum(['owner', 'requester']).default('owner'),
  status: z.enum(['pending', 'denied', 'withdrawn', 'expired']).optional(),
});

// The client API's `ApproveIn`. Embassy acts on the accounts and how long it
// lasts; the narrowing fields are accepted, as the apps send them. The note is
// kept as the permission's `decision_note`.
const approveBody = z.strictObject({
  expiry: z
    .discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('once') }),
      z.strictObject({ mode: z.literal('until'), until: z.iso.datetime({ offset: true }) }),
      z.strictObject({ mode: z.literal('forever') }),
    ])
    .nullish(),
  validity_days: z.int().min(1).max(3650).nullish(),
  connection_id: z.string().nullish(),
  connection_ids: z.array(z.string()).min(1).max(10).nullish(),
  note: z.string().max(280).nullish(),
  execute_now: z.boolean().optional(),
  bindings: z.record(z.string(), z.unknown()).nullish(),
  account_bindings: z.record(z.string(), z.unknown()).nullish(),
  data_window: z.record(z.string(), z.unknown()).nullish(),
  returned_fields: z.array(z.string()).nullish(),
  rate_limit: z.record(z.string(), z.unknown()).nullish(),
  narrowable_params: z.array(z.string()).nullish(),
  guardrails: z.record(z.string(), z.unknown()).nullish(),
  attachment_downloads: z.boolean().optional(),
  /**
   * The owner's device's approval over locked accounts (D202): each account
   * key locked to the holder's agent keys and root, signed by the owner's root.
   */
  device_approval: z
    .strictObject({
      signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
      accounts: z
        .array(
          z.strictObject({
            connection_id: z.string().min(1).max(100),
            held_key: z.string().min(1).max(1024).nullish(),
            copies: z
              .array(
                z.strictObject({
                  agent_key_id: z.string().min(1).max(100),
                  account_key: z.string().min(1).max(1024),
                }),
              )
              .max(100),
          }),
        )
        .min(1)
        .max(10),
    })
    .optional(),
});

// The owner's preview: what the request would read from one of the
// owner's accounts, for the owner alone. Never logged; a write never runs.
const previewBody = z.object({ bindings: z.record(z.string(), z.unknown()).nullish() });
const previewQuery = z.object({ connection_id: z.uuid() });
const denyBody = z.strictObject({ note: z.string().max(280).nullish() });

/** A request's ID in the address, or a 404: an ID that cannot be one names none. */
function requestId(raw: string): Id<'permission'> {
  return idOr('permission', raw, 404, 'request_not_found', 'no such request');
}

/** A request the person is a party to, or the client API's answer for one that is not, or no longer, a request. */
async function visibleRequest({ permissions }: Services, userId: Id<'user'>, raw: string) {
  const id = requestId(raw);
  const view = await permissions.get(userId, id);
  if (!view) throw new ApiError(404, 'request_not_found', 'no such request');
  const p = view.permission;
  if (!isRequest(p))
    throw new ApiError(
      410,
      'request_approved',
      'this request was approved; it is now a permission',
      {
        grant_id: p.id,
        status: grantStatus(p, new Date()),
        role: p.ownerId === userId ? 'owner' : 'requester',
        self: p.ownerId === p.holderId,
      },
    );
  return p;
}

/** A request the owner can still decide, or the client API's refusal. */
/** A device's approval refused, as the client API says it (D202). */
function deviceRefusal(error: unknown): never {
  if (error instanceof AccessError) {
    if (error.reason === 'approval_signature_invalid' || error.reason === 'root_missing')
      throw new ApiError(422, error.reason, error.detail ?? error.message);
    if (error.reason === 'not_found')
      throw new ApiError(422, 'device_approval_invalid', error.detail ?? error.message);
  }
  throw error;
}

async function decidable({ permissions }: Services, userId: Id<'user'>, id: Id<'permission'>) {
  const view = await permissions.get(userId, id);
  if (!view || view.permission.ownerId !== userId)
    throw new ApiError(404, 'request_not_found', 'no such request');
  const p = view.permission;
  if (p.status !== 'pending')
    throw new ApiError(
      409,
      'request_already_decided',
      `this request is already ${isRequest(p) ? p.status : 'approved'}`,
    );
  if (p.requestExpiresAt <= new Date())
    throw new ApiError(409, 'request_expired', 'this request has expired');
  return p;
}

/**
 * The owner's account as the Embassys apps name it, by the connection they show
 * for its kind of data; Embassy's own pages name the account itself.
 */
async function accountsOf(s: Services, userId: Id<'user'>, capability: string) {
  const kind = s.registry.capabilities().get(capability)?.kind;
  const views = await productViews(s, userId);
  return (id: string) =>
    views.find((v) => v.id === id && v.product.kind === kind)?.connection.id ?? id;
}

export const requestRoutes: RouteModule = (app, s) => {
  const { permissions, registry, contract, connections } = s;

  app.get('/v1/requests', async (c) => {
    const user = userOf(c);
    const { role, status } = parseQuery(c, requestQuery);
    const limit = pageLimit(c.req.query('limit'), 25, 100);
    const filters = { list: 'requests', role, status: status ?? null };
    const after = await decodeCursor(c.req.query('cursor'), filters, 2);
    const shape = new Presenter(s, user.userId);
    const { given, received } = await permissions.list(user.userId);
    const pending = status === 'pending';
    const key = (p: Permission) => (pending ? p.requestExpiresAt : p.createdAt).toISOString();
    // Pending soonest to lapse first, as they need deciding; others newest first.
    const order = (a: Permission, b: Permission) => {
      const by =
        key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      return pending ? by : -by;
    };
    const matching = (role === 'owner' ? given : received)
      .map((view) => view.permission)
      .filter((p) => isRequest(p) && (!status || requestStatus(p, shape.now) === status))
      .sort(order);
    const position =
      after && after[0] instanceof Date && typeof after[1] === 'string'
        ? { id: after[1], at: after[0].toISOString() }
        : null;
    if (after && !position)
      throw new ApiError(400, 'cursor_invalid', 'this cursor is malformed; start the list again');
    const rest = position
      ? matching.filter((p) =>
          pending
            ? key(p) > position.at || (key(p) === position.at && p.id > position.id)
            : key(p) < position.at || (key(p) === position.at && p.id < position.id),
        )
      : matching;
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    const next =
      last && rest.length > limit
        ? await encodeCursor([pending ? last.requestExpiresAt : last.createdAt, last.id], filters)
        : null;
    return c.json(
      await Promise.all(page.map((p) => shape.request(p))),
      200,
      pageHeaders(next, matching.length),
    );
  });

  app.get('/v1/requests/:id', async (c) => {
    const user = userOf(c);
    const p = await visibleRequest(s, user.userId, c.req.param('id'));
    return c.json(await new Presenter(s, user.userId).request(p));
  });

  // One staged attachment on the first write of a pending request, for its owner alone (D271).
  const attachmentRefusals: Refusals = ({ reason }) => {
    if (reason === 'not_found' || reason === 'attachment_not_found') return { status: 404 };
    if (reason === 'upload_expired' || reason === 'review_content_changed') return { status: 409 };
    return { status: 400 };
  };
  app.get('/v1/requests/:id/attachments/:index', refusals(attachmentRefusals), async (c) => {
    const user = userOf(c);
    const id = requestId(c.req.param('id'));
    const raw = c.req.param('index');
    if (!/^\d+$/.test(raw)) return apiError(c, 404, 'attachment_not_found', 'no such attachment');
    return fileResponse(await permissions.requestWriteAttachment(user.userId, id, Number(raw)));
  });

  app.post('/v1/requests/:id/approve', async (c) => {
    const user = userOf(c);
    const body = await parseBody(c, approveBody, {});
    const id = requestId(c.req.param('id'));
    const request = await decidable(s, user.userId, id);
    const { expiry, validity_days, connection_id, connection_ids } = body;
    const accountOf = await accountsOf(s, user.userId, request.capability);
    // Exactly one of `connection_id` and `connection_ids` names the accounts.
    const named =
      (connection_id == null) === (connection_ids == null)
        ? null
        : (connection_ids ?? [connection_id!]).map(accountOf);
    const { connectionIds, checkEach, confirmWrite } = await permissions.checkApproval(
      user.userId,
      request,
      {
        connectionIds: named,
        narrowableParams: body.narrowable_params,
        dataWindow: body.data_window,
        guardrails: body.guardrails,
      },
    );
    // The parts the owner kept; a write's are its receipt.
    const capability = registry.capabilities().get(request.capability);
    const parts = approvedFields(
      contract.namesIn(request.capability, null, termsInput(request.terms)),
      capability?.effect ?? 'read',
      body.returned_fields,
    );
    if ('refused' in parts)
      return apiError(
        c,
        422,
        parts.refused,
        parts.refused === 'no_fields_left'
          ? 'a permission that shares no part would be useless; decline instead'
          : "an action's parts are its receipt",
      );
    // Offered only where records have attachments, and while that part is shared.
    if (
      body.attachment_downloads &&
      (!capability?.keep?.files || (parts.fields && !parts.fields.includes('attachments')))
    )
      return apiError(
        c,
        422,
        'attachment_downloads_require_email_attachments',
        'attachments are downloaded only from email whose attachments are shared',
      );
    // The device's approval is checked and kept before the permission is
    // approved, so a refused one approves nothing.
    if (body.device_approval)
      await s.accountLocks
        .approve(request, connectionIds, {
          signature: body.device_approval.signature,
          accounts: body.device_approval.accounts.map((a) => ({
            connectionId: a.connection_id,
            heldKey: a.held_key ?? null,
            copies: a.copies.map((c) => ({
              agentKeyId: c.agent_key_id,
              accountKey: c.account_key,
            })),
          })),
        })
        .catch(deviceRefusal);
    const now = new Date();
    let until: Date | null = null;
    if (expiry?.mode === 'until') {
      until = new Date(expiry.until);
      if (!(until > now))
        return apiError(c, 422, 'expiry_invalid', 'the end must be in the future');
    }
    await permissions.approve(user.userId, id, {
      returnedFields: parts.fields,
      expiry: expiry?.mode === 'until' ? { mode: 'until', until: until! } : (expiry ?? undefined),
      validityDays: validity_days ?? undefined,
      connectionIds,
      note: body.note,
      attachmentDownloads: body.attachment_downloads,
      checkEach,
      confirmWrite,
      executeNow: body.execute_now,
      bindings: body.bindings,
      accountBindings: body.account_bindings
        ? Object.fromEntries(
            Object.entries(body.account_bindings).map(([id, value]) => [accountOf(id), value]),
          )
        : null,
    });
    const view = (await permissions.get(user.userId, id))!;
    // A write's first message or event runs on approval on one account; an
    // exact one waits for the assistant's next call (`execute_now` false).
    const [first] = await permissions.writes(user.userId, id);
    const execution =
      first && first.status !== 'expired'
        ? { execution_id: first.action.id, status: first.status }
        : null;
    return c.json(await new Presenter(s, user.userId).grant(view.permission, execution), 201);
  });

  // What the owner's device needs to approve over locked accounts (D202):
  // their locked accounts of this kind (Row K), the holder's agent keys,
  // and the holder's root lock key when they have one.
  app.get('/v1/requests/:id/keys', async (c) => {
    const user = userOf(c);
    const request = await decidable(s, user.userId, requestId(c.req.param('id')));
    const kind = registry.capabilities().get(request.capability)?.kind;
    const views = (await productViews(s, user.userId)).filter((v) => v.product.kind === kind);
    const locked = await s.accountLocks.accountKeys(user.userId);
    const { agents, holderLockKey } = await s.accountLocks.holderKeys(request);
    return c.json(
      {
        accounts: locked.flatMap((row) =>
          views
            .filter((v) => v.connection.id === row.connectionId)
            .map((v) => ({
              id: v.id,
              connection_id: row.connectionId,
              account_key: row.accountKey,
            })),
        ),
        agents: agents.map((a) => ({ id: a.id, public_key: a.publicKey })),
        holder_lock_key: holderLockKey,
        // What the device signs names these (`approvalStatement`).
        owner_id: request.ownerId,
        holder_id: request.holderId,
        capability: request.capability,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.post('/v1/requests/:id/preview', async (c) => {
    const user = userOf(c);
    const query = parseQuery(c, previewQuery);
    const body = await parseBody(c, previewBody, {});
    const view = await permissions.get(user.userId, requestId(c.req.param('id')));
    // An approved one has no request left to preview.
    if (!view || !isRequest(view.permission))
      return apiError(c, 404, 'request_not_found', 'no such request');
    const request = view.permission;
    if (request.ownerId !== user.userId)
      return apiError(c, 403, 'not_owner', 'only the owner of this request can preview it');
    // The account as approving names it: the apps' per-product connection, or the account.
    const account = (await accountsOf(s, user.userId, request.capability))(query.connection_id);
    const serving = await connections.serving(user.userId, request.capability, {
      includeInactive: true,
    });
    const row = serving.find((one) => one.id === account);
    if (!row)
      return apiError(
        c,
        404,
        'connector_not_found',
        'no such connector, or it cannot serve this request',
      );
    if (row.status !== 'active')
      return apiError(
        c,
        409,
        'connector_reauth_required',
        'reconnect this account before approving',
      );
    return c.json(await permissions.preview(request, row.id, body.bindings));
  });

  app.post('/v1/requests/:id/deny', async (c) => {
    const user = userOf(c);
    const body = await parseBody(c, denyBody, {});
    const id = requestId(c.req.param('id'));
    await decidable(s, user.userId, id);
    await permissions.deny(user.userId, id, body.note);
    return c.json(
      await new Presenter(s, user.userId).request(
        (await permissions.get(user.userId, id))!.permission,
      ),
    );
  });

  app.post('/v1/requests/:id/withdraw', async (c) => {
    const user = userOf(c);
    const id = requestId(c.req.param('id'));
    const view = await permissions.get(user.userId, id);
    if (!view || view.permission.holderId !== user.userId || !isRequest(view.permission))
      return apiError(c, 404, 'request_not_found', 'no such request');
    if (view.permission.status !== 'pending')
      return apiError(
        c,
        409,
        'request_already_decided',
        `this request is already ${view.permission.status}`,
      );
    await permissions.withdraw(user.userId, id);
    return c.json(
      await new Presenter(s, user.userId).request(
        (await permissions.get(user.userId, id))!.permission,
      ),
    );
  });

  // The old address of a request (`/requests/:id`, in links already sent)
  // opens on the asker's side for the asker, and on the
  // owner's otherwise.
  app.get('/requests/:id', async (c) => {
    const user = signedInOf(c);
    const page = s.path(s.links.request(c.req.param('id')));
    if (!user)
      return c.redirect(`${s.path(s.links.webLogin())}?return_to=${encodeURIComponent(page)}`);
    const known = parseId('permission', c.req.param('id'));
    const view = known ? await permissions.get(user.userId, known) : null;
    const asker = view && view.permission.ownerId !== user.userId;
    return c.redirect(asker ? s.path(s.links.sharedRequest(c.req.param('id'))) : page);
  });
};

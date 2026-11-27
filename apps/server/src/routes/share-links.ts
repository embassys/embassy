/**
 * Share links and saved links in the client API (`/v1/share-links…`,
 * `/v1/saved-links…`). See `../share-links-api.ts` for the shapes.
 */
import { AccessError, canonical } from '@embassys/core';
import * as z from 'zod';
import {
  type ApiStatus,
  apiError,
  decodeCursor,
  encodeCursor,
  pageHeaders,
  pageLimit,
  traceId,
} from '../api.ts';
import { envoyTemplate } from '../catalog.ts';
import { productViews } from '../connections-api.ts';
import {
  isOff,
  parseBody,
  parseQuery,
  parseValue,
  refusals,
  uuidOf,
  type Refusals,
} from '../errors.ts';
import { approvedFields, sharedFields } from '../permission-api.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';
import { namesOf, savedLinkOut, shareLinkOut, type LinkLookups } from '../share-links-api.ts';

const BOOLEAN = /^(1|0|true|false|t|f|yes|no|y|n|on|off)$/i;
const TRUE = /^(1|true|t|yes|y|on)$/i;

/** `include_inactive` as Envoy reads a boolean in a query string. */
const listQuery = z.object({
  include_inactive: z
    .string()
    .regex(BOOLEAN, 'must be a boolean')
    .default('false')
    .transform((value) => TRUE.test(value)),
});

const createBody = z.strictObject({
  template: z.string(),
  connection_id: z.uuid(),
  expires_in_hours: z.int().positive(),
  params: z.record(z.string(), z.unknown()).default({}),
  bindings: z.record(z.string(), z.unknown()).nullish(),
  returned_fields: z.array(z.string()).nullish(),
  data_window: z.record(z.string(), z.unknown()).nullish(),
  rate_limit: z.record(z.string(), z.unknown()).nullish(),
  max_uses: z
    .int()
    .positive()
    .max(2 ** 31 - 1)
    .nullish(),
  label: z.string().max(200).nullish(),
});

const revokeBody = z.strictObject({ reason: z.string().max(500).nullish() });

const redeemBody = z.strictObject({
  token: z.string().min(1).max(200),
  params: z.record(z.string(), z.unknown()).default({}),
  cursor: z.string().nullish(),
  page_size: z.int().positive().max(200).nullish(),
});

const saveBody = z.strictObject({
  link: z.string().trim().min(1).max(2048),
  nickname: z.string().trim().min(1).max(120).nullish(),
});

const labelBody = z.strictObject({
  nickname: z.string().trim().min(1).max(120).nullish(),
});

/** How each refusal is answered: its status and the client API's reason. */
const STATUS: Record<string, ApiStatus> = {
  template_not_found: 404,
  template_not_shareable: 422,
  expiry_required: 422,
  expiry_too_long: 422,
  max_uses_invalid: 422,
  window_not_supported: 422,
  window_required: 422,
  window_too_long: 422,
  no_fields_left: 422,
  owner_binding_required: 422,
  calendar_invalid: 422,
  invalid_input: 422,
  page_size_invalid: 422,
  pagination_not_supported: 422,
  share_link_invalid: 422,
  connector_not_found: 404,
  share_link_not_found: 404,
  saved_link_not_found: 404,
  target_not_found: 404,
  connector_reauth_required: 409,
  too_many_active_links: 409,
  link_not_found: 403,
  param_not_narrowable: 403,
  grant_revoked: 410,
  grant_expired: 410,
  grant_not_yet_valid: 410,
  link_exhausted: 410,
  cursor_invalid: 400,
  rate_limited: 429,
};

/** The client API's answers to the core's refusals on share links, with `Retry-After` when limited. */
const SHARE_LINK_REFUSALS: Refusals = ({ reason }) => ({
  status:
    STATUS[reason] ?? (reason.startsWith('cursor_mismatch') ? 400 : isOff(reason) ? 503 : 409),
});

export const shareLinkRoutes: RouteModule = (app, s) => {
  const { shareLinks, connections, registry, contract } = s;
  const options: LinkLookups = { connections, contract, person: (id) => s.permissions.person(id) };
  app.use('/v1/share-links/*', refusals(SHARE_LINK_REFUSALS));
  app.use('/v1/saved-links/*', refusals(SHARE_LINK_REFUSALS));

  app.post('/v1/share-links', async (c) => {
    const user = { id: userOf(c).userId };
    const data = await parseBody(c, createBody);
    // No contract carries a window apart from its params.
    if (data.data_window)
      return apiError(
        c,
        422,
        'window_not_supported',
        'this template takes its window as a parameter, not separately',
      );
    const capability = contract.capabilityOfTemplate(data.template);
    if (!capability || !registry.capabilities().has(capability))
      return apiError(c, 404, 'template_not_found', 'no such template');
    if (!shareLinks.shareable(capability))
      throw new AccessError(
        'template_not_shareable',
        'share links read only, and never a location',
      );
    // The app names the account as its connection: one kind of data on one account.
    const view = (await productViews(s, user.id)).find((v) => v.id === data.connection_id);
    if (!view || view.product.kind !== registry.capabilities().get(capability)?.kind)
      throw new AccessError('connector_not_found', 'no such account, or it cannot serve this');
    const names = contract.namesIn(capability, view.connection.connector);
    const parts = approvedFields(names, 'read', data.returned_fields);
    if ('refused' in parts)
      return apiError(c, 422, parts.refused, 'a link that returns no fields would be useless');
    const made = await shareLinks.create(user.id, {
      capability,
      connectionId: view.connection.id,
      input: contract.inputOfParams(capability, data.params),
      expiresInHours: data.expires_in_hours,
      maxUses: data.max_uses ?? null,
      returnedFields: parts.fields,
      bindings: data.bindings,
      label: data.label ?? null,
    });
    return c.json(
      { link: await shareLinkOut(options, made.link, new Date()), token: made.token },
      201,
    );
  });

  // The caller's own links, newest first, live ones only unless asked, as a
  // bare list continued with `X-Next-Cursor`.
  app.get('/v1/share-links', async (c) => {
    const user = { id: userOf(c).userId };
    const { include_inactive: includeInactive } = parseQuery(c, listQuery);
    const limit = pageLimit(c.req.query('limit'), 50, 100);
    const filters = { list: 'share_links', viewer: user.id, include_inactive: includeInactive };
    const after = await decodeCursor(c.req.query('cursor') || undefined, filters, 2);
    const now = new Date();
    const position =
      after && after[0] instanceof Date && typeof after[1] === 'string'
        ? { at: after[0].getTime(), id: after[1] }
        : null;
    if (after && !position)
      return apiError(c, 400, 'cursor_invalid', 'this cursor is malformed; start the list again');
    const rest = (await shareLinks.list(user.id)).filter(
      (l) =>
        (includeInactive || (l.status === 'active' && l.expiresAt > now)) &&
        (!position ||
          l.createdAt.getTime() < position.at ||
          (l.createdAt.getTime() === position.at && l.id < position.id)),
    );
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    const next =
      last && rest.length > limit ? await encodeCursor([last.createdAt, last.id], filters) : null;
    return c.json(
      await Promise.all(page.map((link) => shareLinkOut(options, link, now))),
      200,
      pageHeaders(next),
    );
  });

  // Anyone holding the token reads, with no account: the token travels in
  // the body, so the edge limits the address rather than each guess.
  app.post('/v1/share-links/redeem', async (c) => {
    const body = await parseBody(c, redeemBody);
    const started = Date.now();
    const trace = traceId(c);
    const link = await shareLinks.byToken(body.token);
    if (!link) throw new AccessError('link_not_found', 'this link is not valid');
    // A reader may not narrow or widen what the owner set.
    if (
      Object.keys(body.params).length > 0 &&
      canonical(body.params) !== canonical(contract.linkParams(link.capability, link.input))
    )
      return apiError(
        c,
        403,
        'param_not_narrowable',
        'a share link reads exactly what its owner set; it cannot be narrowed or widened',
      );
    const { result } = await shareLinks.redeem(body.token, {
      cursor: body.cursor,
      pageSize: body.page_size,
      traceId: trace,
      signal: c.req.raw.signal,
    });
    const capability = registry.capabilities().get(link.capability);
    const list = capability?.list;
    const output = result.output as Record<string, unknown>;
    const records = list ? output[list.records] : [output];
    const names = await namesOf(options, link);
    return c.json({
      records: Array.isArray(records) ? records : [],
      next_cursor: list?.cursor ? (output[list.cursor.output] ?? null) : null,
      grant_id: link.id,
      template: names.templateRef,
      returned_fields: sharedFields(names, link.terms),
      effective_query: envoyTemplate(names.templateRef)?.operation ?? link.capability,
      total: null,
      remaining_records_today: null,
      trace_id: trace,
      latency_ms: Date.now() - started,
      untrusted_content: true,
    });
  });

  app.get('/v1/share-links/:id', async (c) => {
    const user = { id: userOf(c).userId };
    const id = parseValue(uuidOf('shareLink'), c.req.param('id'));
    return c.json(await shareLinkOut(options, await shareLinks.get(user.id, id), new Date()));
  });

  app.post('/v1/share-links/:id/revoke', async (c) => {
    const user = { id: userOf(c).userId };
    const id = parseValue(uuidOf('shareLink'), c.req.param('id'));
    const body = await parseBody(c, revokeBody, {});
    const link = await shareLinks.revoke(user.id, id, body.reason ?? null);
    return c.json(await shareLinkOut(options, link, new Date()));
  });

  // Keeping a link someone shared: nothing is read and no use is spent.
  app.post('/v1/saved-links', async (c) => {
    const user = { id: userOf(c).userId };
    const body = await parseBody(c, saveBody);
    const saved = await shareLinks.save(user.id, body.link, body.nickname ?? null);
    return c.json(await savedLinkOut(options, saved, new Date()), 201);
  });

  app.patch('/v1/saved-links/:id', async (c) => {
    const user = { id: userOf(c).userId };
    const id = parseValue(uuidOf('savedShareLink'), c.req.param('id'));
    const body = await parseBody(c, labelBody);
    const renamed = await shareLinks.rename(user.id, id, body.nickname ?? null);
    return c.json({ id: renamed.id, nickname: renamed.nickname });
  });

  app.delete('/v1/saved-links/:id', async (c) => {
    const user = { id: userOf(c).userId };
    const id = parseValue(uuidOf('savedShareLink'), c.req.param('id'));
    await shareLinks.remove(user.id, id);
    return c.json({ removed: true });
  });
};

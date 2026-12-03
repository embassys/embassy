/**
 * Activity in the client API's shapes (contracts/openapi.json):
 * `GET /v1/access-log` and `GET /v1/grants/{grant_id}/access-log`, the uses
 * themselves (`AccessLogOut`), and `GET /v1/access-log/days`, the allowed
 * and refused uses per local day that the apps' Home shows (`AccessDaysOut`).
 *
 * Each use is listed with its action, the contract's operation as
 * `effective_query`, the parts it returned and no `caller_params`. The lists
 * show uses under a permission only, so they leave out uses under none (the
 * owner's own, from before D42).
 */
import { DETAILS, toolsOf, type Person } from '@embassys/core';
import { deviceOf, type ConnectorRegistry } from '@embassys/connector-sdk';
import {
  idOf,
  idSchema,
  parseId,
  type AccessLogFilter,
  type AccessLogRecord,
  type Connection,
  type Id,
  type Side,
} from '@embassys/storage';
import type { Context } from 'hono';
import * as z from 'zod';
import { ApiError, apiError, decodeCursor, encodeCursor, pageHeaders, pageLimit } from '../api.ts';
import { envoyTemplate } from '../catalog.ts';
import type { ClientContract } from '../client-contract.ts';
import { envoyConnectionId, productViews } from '../connections-api.ts';
import { assistantsOf } from '../credentials.ts';
import { parseQuery } from '../errors.ts';
import { isRequest, userBrief } from '../permission-api.ts';
import { userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';

/**
 * The client API's `outcome` for each of Embassy's refusals, for
 * compatibility with the Embassys apps (docs/compatibility.md): an account
 * or permission that cannot be used is `grant_inactive`, a provider failure
 * `upstream_error`, and anything else the policy's refusal, `denied_policy`.
 * The reason itself is the `denial_reason`.
 */
const OUTCOMES: Record<string, string[]> = {
  ok: ['ok'],
  rate_limited: ['rate_limited'],
  grant_inactive: [
    'reconnect_required',
    'insufficient_scope',
    'not_connected',
    'permission_inactive',
    'review_expired',
  ],
  upstream_error: [
    'upstream_error',
    'provider_configuration_error',
    'temporarily_unavailable',
    'response_too_large',
    'invalid_response',
    'error',
  ],
};
const CLASSED = Object.values(OUTCOMES).flat();

/** A refusal of a service the admin turned off, `integration_disabled:<slug>`, is listed as a provider failure. */
const OFF = 'integration_disabled:';

function envoyOutcome(outcome: string): string {
  if (outcome.startsWith(OFF)) return 'upstream_error';
  return (
    Object.entries(OUTCOMES).find(([, reasons]) => reasons.includes(outcome))?.[0] ??
    'denied_policy'
  );
}

/** The outcome a service turned off is logged under, one per kind of data. */
function offOutcomes(registry: ConnectorRegistry, contract: ClientContract): string[] {
  return registry
    .definitions()
    .flatMap((definition) =>
      definition.kinds.map((kind) => OFF + contract.service(definition, kind).slug),
    );
}

/** The stored outcomes that are the client API's `outcome`. */
function outcomeFilter(
  outcome: string,
  registry: ConnectorRegistry,
  contract: ClientContract,
): Pick<AccessLogFilter, 'outcomes' | 'exceptOutcomes'> {
  if (outcome === 'denied_policy')
    return { exceptOutcomes: [...CLASSED, ...offOutcomes(registry, contract)] };
  if (outcome === 'upstream_error')
    return { outcomes: [...OUTCOMES.upstream_error!, ...offOutcomes(registry, contract)] };
  return { outcomes: OUTCOMES[outcome] ?? [] };
}

const instant = z.iso.datetime({ offset: true, local: true }).transform((value) => new Date(value));

const listQuery = z.object({
  role: z.enum(['owner', 'requester']).default('owner'),
  since: instant.optional(),
  until: instant.optional(),
  outcome: z.string().max(64).optional(),
  counterpart: z.string().min(1).max(128).pipe(idSchema('user')).optional(),
  grant_id: z.uuid().pipe(idSchema('permission')).optional(),
  connection_id: z.uuid().pipe(idSchema('connection')).optional(),
});

const daysQuery = z.object({
  role: z.enum(['owner', 'requester']).default('owner'),
  days: z.coerce.number().int().min(1).max(31).default(7),
  tz: z.string().max(64).default('UTC'),
  grant_id: z.uuid().pipe(idSchema('permission')).optional(),
});

const DAY = 24 * 60 * 60 * 1000;

/** `at`'s calendar date in `zone`, as `YYYY-MM-DD`. */
function localDate(format: Intl.DateTimeFormat, at: Date): string {
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The `days` local dates ending today, oldest first. */
function lastDates(today: string, days: number): string[] {
  const end = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) =>
    new Date(end - (days - 1 - i) * DAY).toISOString().slice(0, 10),
  );
}

/** What turning log entries into the client API's `AccessLogOut` looks up, once per page. */
function renderer(
  {
    storage,
    registry,
    contract,
    auth,
    permissions,
  }: Pick<Services, 'storage' | 'registry' | 'contract' | 'auth' | 'permissions'>,
  viewerId: Id<'user'>,
) {
  const people = new Map<Id<'user'>, Promise<Person | null>>();
  const person = (id: Id<'user'>) => {
    if (!people.has(id)) people.set(id, permissions.person(id));
    return people.get(id)!;
  };
  let accounts: Promise<Map<string, Connection>> | null = null;
  let credentials: Promise<Map<string, string>> | null = null;
  // Each capability's first connector, a provider's before an owner's device.
  const capabilities = new Map(
    registry
      .definitions()
      .toSorted((a, b) => Number(deviceOf(b) !== null) - Number(deviceOf(a) !== null))
      .flatMap((d) =>
        d.capabilities.map((cap) => [cap.id, { connector: d.id, effect: cap.effect }] as const),
      ),
  );
  // A tool by its ID (D263): a capability's, or its detailed read's.
  const toolLabel = (id: string) => {
    const capability = registry.capabilities().get(id.replace(DETAILS, ''));
    return (capability && toolsOf(capability).find((tool) => tool.id === id)?.label) ?? id;
  };
  const parts = new Map<Id<'permission'>, Promise<string[] | null>>();
  const keptParts = (id: Id<'permission'>) => {
    if (!parts.has(id))
      parts.set(
        id,
        storage
          .as(viewerId)
          .permissions.get(id)
          .then((p) => {
            return p?.terms.returned_fields ?? null;
          }),
      );
    return parts.get(id)!;
  };
  return async (entry: AccessLogRecord) => {
    const ownerView = entry.ownerId === viewerId;
    const requesterView = entry.requesterId === viewerId;
    const capability = capabilities.get(entry.capability);
    let account: Connection | undefined;
    if (ownerView && entry.connectionId) {
      accounts ??= storage.system.connections
        .list(viewerId)
        .then((rows) => new Map(rows.map((row) => [row.id, row])));
      account = (await accounts).get(entry.connectionId);
    }
    const names = contract.namesIn(entry.capability, account?.connector ?? capability?.connector);
    const template = envoyTemplate(entry.template ?? names.templateRef);
    const read = capability?.effect !== 'write';
    const ok = entry.outcome === 'ok';
    let credential: string | null = null;
    if (requesterView) {
      // Each registration of an agent, as the agent is listed now (D239).
      credentials ??= assistantsOf(auth, storage, viewerId).then(
        (list) => new Map(list.flatMap((a) => a.clientIds.map((id) => [id, a.credentialId]))),
      );
      credential = (await credentials).get(entry.actor) ?? null;
    }
    const requester = entry.requesterId ? await person(entry.requesterId) : null;
    // What the use returned, as recorded; entries from before it was recorded
    // show the parts the permission keeps now.
    let fields = entry.fields;
    if (!fields) {
      const left = entry.permissionId ? await keptParts(entry.permissionId) : null;
      fields =
        ok && read
          ? (template?.returned_fields ?? []).filter((f) => !left || left.includes(f))
          : [];
    }
    return {
      account: account ? account.label : null,
      action: entry.action ?? (read ? 'query' : 'execute'),
      bytes_returned: entry.bytes,
      caller_params: {},
      connection_id: account ? await envoyConnectionId(account.id, names.connectorSlug) : null,
      connector_slug: names.connectorSlug,
      credential_id: credential,
      denial_reason: ok ? null : entry.outcome,
      effective_query: template?.operation ?? entry.capability,
      fields_returned: fields,
      grant_id: (entry.permissionId ?? entry.shareLinkId)!,
      latency_ms: entry.latencyMs,
      occurred_at: entry.at.toISOString(),
      outcome: envoyOutcome(entry.outcome),
      owner_user_id: entry.ownerId,
      records_returned: ok ? (entry.records ?? (read ? 0 : 1)) : 0,
      requester: entry.requesterId ? userBrief(requester, entry.requesterId) : null,
      share_link_id: entry.shareLinkId,
      // Who held what was used: a person, or whoever had a share link's token.
      subject_kind: entry.shareLinkId ? 'link' : 'user',
      trace_id: entry.traceId ?? entry.id.replaceAll('-', ''),
      // Embassy's own (D264): the server approved this use itself, its tool being set to Auto.
      auto_approval: entry.auto
        ? { tool_id: entry.auto.tool, tool: toolLabel(entry.auto.tool), note: entry.auto.note }
        : null,
    };
  };
}

/** Which of the viewer's log entries a page lists, besides their side (`ScopedAccessLog.page`). */
type Filter = Omit<AccessLogFilter, 'limit' | 'before' | 'ownerId' | 'requesterId'> & {
  counterpart?: Id<'user'>;
};

export const activityRoutes: RouteModule = (app, options) => {
  const { storage, registry, contract, permissions } = options;

  /** One page of the viewer's own log on one side, newest first, continued with `X-Next-Cursor`. */
  const page = async (
    c: Context,
    viewerId: Id<'user'>,
    side: Side,
    filter: Filter,
    filters: Record<string, unknown>,
  ) => {
    const limit = pageLimit(c.req.query('limit'), 50, 200);
    const after = await decodeCursor(c.req.query('cursor') || undefined, filters, 2);
    if (after && !(after[0] instanceof Date && typeof after[1] === 'string'))
      throw new ApiError(400, 'cursor_invalid', 'this cursor is malformed; start the list again');
    const rows = await storage.as(viewerId).accessLog.page(side, {
      ...filter,
      // The cursor was sealed here, with the entry's own ID.
      before: after
        ? { at: after[0] as Date, id: idOf('accessLogEntry', after[1] as string) }
        : undefined,
      limit: limit + 1,
    });
    const shown = rows.slice(0, limit);
    const last = shown.at(-1);
    const next =
      rows.length > limit && last ? await encodeCursor([last.at, last.id], filters) : null;
    const render = renderer(options, viewerId);
    return c.json(await Promise.all(shown.map(render)), 200, pageHeaders(next));
  };

  app.get('/v1/access-log', async (c) => {
    const user = { id: userOf(c).userId };
    const { role, since, until, outcome, counterpart, grant_id, connection_id } = parseQuery(
      c,
      listQuery,
    );
    const owner = role === 'owner';
    if (connection_id && !owner)
      return apiError(c, 422, 'connection_id_owner_only', 'connection_id needs role=owner');
    const filter: Filter = {
      ...(counterpart ? { counterpart } : {}),
      ...(outcome ? outcomeFilter(outcome, registry, contract) : {}),
      permissionId: grant_id,
      since,
      until,
    };
    if (connection_id) {
      // One kind of data on one of the owner's accounts: that account's uses of that kind.
      const product = (await productViews(options, user.id)).find(
        (view) => view.id === connection_id,
      );
      const definition = registry.definitions().find((d) => d.id === product?.connection.connector);
      filter.connectionId = product?.connection.id ?? connection_id;
      filter.capabilities = (definition?.capabilities ?? [])
        .filter((cap) => cap.kind === product?.product.kind)
        .map((cap) => cap.id);
    }
    const filters = {
      list: 'access_log',
      viewer: user.id,
      role,
      since: since?.toISOString() ?? null,
      until: until?.toISOString() ?? null,
      outcome: outcome ?? null,
      counterpart: counterpart ?? null,
      grant_id: grant_id ?? null,
      connection_id: connection_id ?? null,
    };
    return page(c, user.id, owner ? 'owner' : 'holder', filter, filters);
  });

  app.get('/v1/grants/:id/access-log', async (c) => {
    const user = { id: userOf(c).userId };
    // Either party to the grant may read its history; anyone else gets a 404.
    const id = parseId('permission', c.req.param('id'));
    const view = id ? await permissions.get(user.id, id) : null;
    if (!id || !view || isRequest(view.permission))
      return apiError(c, 404, 'grant_not_found', 'no such grant');
    const filters = { list: 'grant_access_log', viewer: user.id, grant: id };
    const side = view.permission.ownerId === user.id ? 'owner' : 'holder';
    return page(c, user.id, side, { permissionId: id }, filters);
  });

  app.get('/v1/access-log/days', async (c) => {
    const user = { id: userOf(c).userId };
    const { role, days, tz, grant_id: permissionId } = parseQuery(c, daysQuery);
    let format: Intl.DateTimeFormat;
    try {
      format = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
    } catch {
      return apiError(c, 400, 'timezone_invalid', 'tz must be an IANA time zone name');
    }
    const now = new Date();
    const dates = lastDates(localDate(format, now), days);
    // Wide enough for any zone; each use is then placed by its local date.
    const uses = await storage.as(user.id).accessLog.uses(role === 'owner' ? 'owner' : 'holder', {
      since: new Date(Date.parse(`${dates[0]}T00:00:00Z`) - DAY),
      until: new Date(now.getTime() + DAY),
      permissionId,
    });
    const counts = new Map(dates.map((date) => [date, { allowed: 0, refused: 0 }]));
    const people = new Set<string>();
    let throughLinks = 0;
    for (const use of uses) {
      const day = counts.get(localDate(format, use.at));
      if (!day) continue;
      // Allowed means `ok`; every other outcome is refused.
      if (use.outcome === 'ok') {
        day.allowed++;
        if (use.counterpart) people.add(use.counterpart);
        // A share link's reader names nobody, so it counts here and not in `people`.
        if (use.viaLink) throughLinks++;
      } else day.refused++;
    }
    const out = dates.map((date) => ({ date, ...counts.get(date)! }));
    return c.json({
      days: out,
      allowed: out.reduce((sum, day) => sum + day.allowed, 0),
      refused: out.reduce((sum, day) => sum + day.refused, 0),
      people: people.size,
      through_links: throughLinks,
    });
  });
};

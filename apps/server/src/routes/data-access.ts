/**
 * One agent on each kind of your data and of what others share with you
 * (D187): `GET /v1/credentials/{id}/data-access` answers both sections, your
 * own data per account and kind of data (`own`) and what others share per
 * person and kind of data (`shared`); `PUT …/data-access/own/{connection_id}/{kind}`
 * and `PUT …/data-access/shared/{user_id}/{kind}` set one. A setting applies
 * to every use of the agent under any permission it covers, now or later
 * (`packages/core/src/permissions/gate.ts`). Embassy's own routes beside
 * Envoy's `/v1/credentials`; not `…/access`, which Envoy removed on
 * 2026-10-13. Only a person signed in reaches `/v1`, never an agent's token,
 * and only for their own agents.
 */
import type { AgentAccessState, OwnAccessOut, SharedAccessOut } from '@embassys/contracts';
import type { Id, OwnAccess, Permission, SharedAccess } from '@embassys/storage';
import * as z from 'zod';
import { ApiError } from '../api.ts';
import { productViews, type ProductView } from '../connections-api.ts';
import { assistantsOf } from '../credentials.ts';
import { parseBody, parseValue } from '../errors.ts';
import { grantStatus, isRequest, userBrief } from '../permission-api.ts';
import { userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';

const stateBody = z.strictObject({ state: z.enum(['allowed', 'ask', 'blocked']) });
/** A kind's ID as connectors declare it (`defineKind`). */
const kindParam = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(64);

/** One of the person's agents by the id the API knows it by, or a 404. */
async function ownAssistant({ auth, storage }: Services, userId: Id<'user'>, id: string) {
  // By the id of any of its registrations (D239).
  const found = (await assistantsOf(auth, storage, userId)).find((a) =>
    a.credentialIds.includes(id),
  );
  if (!found) throw new ApiError(404, 'credential_not_found', 'no such assistant');
  return found;
}

const kindName = (s: Services, kind: string) => s.registry.kind(kind)?.label ?? kind;
const kindOf = (s: Services, capability: string) => s.registry.capabilities().get(capability)?.kind;

/**
 * When this agent last used each kind of data, on its person's own accounts
 * (by account) or on what each person shares (by person), from the latest
 * uses that went through.
 */
async function lastUses(s: Services, userId: Id<'user'>, clientIds: string[]) {
  const log = s.storage.as(userId).accessLog;
  const [own, asked] = await Promise.all([
    log.page('owner', { counterpart: userId, outcomes: ['ok'], limit: 1000 }),
    log.page('holder', { outcomes: ['ok'], limit: 1000 }),
  ]);
  const last = new Map<string, Date>();
  const note = (key: string, at: Date) => {
    if (!last.has(key)) last.set(key, at);
  };
  for (const use of own)
    if (clientIds.includes(use.actor) && use.connectionId)
      note(`own ${use.connectionId} ${kindOf(s, use.capability)}`, use.at);
  for (const use of asked)
    if (clientIds.includes(use.actor) && use.ownerId !== userId)
      note(`shared ${use.ownerId} ${kindOf(s, use.capability)}`, use.at);
  return last;
}

/** The person's connected kinds of data, by kind's name and then account. */
async function connected(s: Services, userId: Id<'user'>): Promise<ProductView[]> {
  return (await productViews(s, userId))
    .filter((v) => v.product.status === 'connected')
    .sort(
      (a, b) =>
        kindName(s, a.product.kind).localeCompare(kindName(s, b.product.kind)) ||
        a.connection.label.localeCompare(b.connection.label),
    );
}

function ownItem(
  s: Services,
  view: ProductView,
  settings: OwnAccess[],
  used: Map<string, Date>,
): OwnAccessOut {
  const { kind } = view.product;
  const state: AgentAccessState =
    settings.find((o) => o.connectionId === view.connection.id && o.kind === kind)?.state ??
    'allowed';
  return {
    connection_id: view.id,
    kind,
    kind_name: kindName(s, kind),
    label: `${kindName(s, kind)} · ${view.connection.label}`,
    account: view.connection.label,
    connector_slug: view.slug,
    state,
    last_used_at: used.get(`own ${view.connection.id} ${kind}`)?.toISOString() ?? null,
  };
}

/**
 * What each person shares with the holder, per kind of data: every pair
 * with a live permission, and any pair this agent is set on whose person is
 * still here, by person's name and then kind.
 */
async function sharedItems(
  s: Services,
  userId: Id<'user'>,
  settings: SharedAccess[],
  used: Map<string, Date>,
): Promise<SharedAccessOut[]> {
  const now = new Date();
  const live = (await s.permissions.list(userId)).received
    .map((v) => v.permission)
    .filter((p) => p.ownerId !== userId && !isRequest(p) && grantStatus(p, now) === 'active');
  const pairs = new Map<string, { ownerId: Id<'user'>; kind: string; held: Permission[] }>();
  const pair = (ownerId: Id<'user'>, kind: string) => {
    const key = `${ownerId} ${kind}`;
    if (!pairs.has(key)) pairs.set(key, { ownerId, kind, held: [] });
    return pairs.get(key)!;
  };
  for (const p of live) {
    const kind = kindOf(s, p.capability);
    if (kind) pair(p.ownerId, kind).held.push(p);
  }
  for (const setting of settings) pair(setting.ownerId, setting.kind);
  const items: SharedAccessOut[] = [];
  for (const { ownerId, kind, held } of pairs.values()) {
    const person = await s.permissions.person(ownerId);
    if (!person) continue;
    const owner = userBrief(person, ownerId);
    const only = held.length === 1 ? held[0]! : null;
    items.push({
      owner,
      kind,
      kind_name: kindName(s, kind),
      label: `${owner.display_name} · ${kindName(s, kind)}`,
      state: settings.find((x) => x.ownerId === ownerId && x.kind === kind)?.state ?? 'allowed',
      permissions: held.length,
      ends_at: only?.validUntil?.toISOString() ?? null,
      last_used_at: used.get(`shared ${ownerId} ${kind}`)?.toISOString() ?? null,
    });
  }
  return items.sort(
    (a, b) =>
      a.owner.display_name.localeCompare(b.owner.display_name) ||
      a.kind_name.localeCompare(b.kind_name),
  );
}

export const dataAccessRoutes: RouteModule = (app, s) => {
  app.get('/v1/credentials/:id/data-access', async (c) => {
    const userId = userOf(c).userId;
    const { clientId, clientIds } = await ownAssistant(s, userId, c.req.param('id'));
    const mine = s.storage.as(userId).permissions;
    const [views, own, shared, used] = await Promise.all([
      connected(s, userId),
      mine.ownAccess(clientId),
      mine.sharedAccess(clientId),
      lastUses(s, userId, clientIds),
    ]);
    return c.json({
      own: views.map((view) => ownItem(s, view, own, used)),
      shared: await sharedItems(s, userId, shared, used),
    });
  });

  app.put('/v1/credentials/:id/data-access/own/:connection/:kind', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, stateBody, {});
    const { clientId, clientIds, settingClientIds } = await ownAssistant(
      s,
      userId,
      c.req.param('id'),
    );
    const kind = parseValue(kindParam, c.req.param('kind'));
    const connection = c.req.param('connection');
    // The connection as `/v1/connections` names it, or the account's own id with the kind.
    const view = (await connected(s, userId)).find(
      (v) => v.product.kind === kind && (v.id === connection || v.connection.id === connection),
    );
    if (!view)
      throw new ApiError(404, 'connector_not_found', 'no such kind of data on your accounts');
    const mine = s.storage.as(userId).permissions;
    // Every install of a local agent at once (D239).
    for (const id of settingClientIds)
      await mine.setOwnAccess(id, view.connection.id, kind, body.state, new Date());
    const [own, used] = await Promise.all([
      mine.ownAccess(clientId),
      lastUses(s, userId, clientIds),
    ]);
    return c.json(ownItem(s, view, own, used));
  });

  app.put('/v1/credentials/:id/data-access/shared/:person/:kind', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, stateBody, {});
    const { clientId, clientIds, settingClientIds } = await ownAssistant(
      s,
      userId,
      c.req.param('id'),
    );
    const kind = parseValue(kindParam, c.req.param('kind'));
    const personId = c.req.param('person');
    // Only someone who gave you a permission of this kind, at any time.
    const given = (await s.permissions.list(userId)).received.some(
      (v) =>
        v.permission.ownerId === personId &&
        v.permission.ownerId !== userId &&
        !isRequest(v.permission) &&
        kindOf(s, v.permission.capability) === kind,
    );
    if (!given)
      throw new ApiError(
        404,
        'grant_not_found',
        'this person has shared nothing of this kind with you',
      );
    const ownerId = personId as Id<'user'>;
    const mine = s.storage.as(userId).permissions;
    for (const id of settingClientIds)
      await mine.setSharedAccess(id, ownerId, kind, body.state, new Date());
    const [shared, used] = await Promise.all([
      mine.sharedAccess(clientId),
      lastUses(s, userId, clientIds),
    ]);
    const item = (await sharedItems(s, userId, shared, used)).find(
      (i) => i.owner.id === ownerId && i.kind === kind,
    );
    return c.json(item);
  });
};

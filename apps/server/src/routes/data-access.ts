/**
 * One agent on each kind of your data, for apps made before D263:
 * `GET /v1/credentials/{id}/data-access` answers your own data per account
 * and kind of data (`own`) and `PUT …/data-access/own/{connection_id}/{kind}`
 * sets one. A kind now has a tool for each thing an agent can do with it,
 * Allowed, Ask each time or Blocked for each agent (D263): a kind reads as
 * the strictest of its reads for this agent, and setting one sets all its
 * tools for this agent, Allowed taking this agent's own settings off so
 * the setting for all agents applies. What others share has no agent
 * settings any more: `shared` is empty and
 * `PUT …/data-access/shared/{user_id}/{kind}` answers 410
 * `agent_settings_removed`. Only a person signed in reaches `/v1`, never an
 * agent's token, and only for their own agents.
 */
import type { AgentAccessState, OwnAccessOut } from '@embassys/contracts';
import { stateOf, toolsOf, type Tool } from '@embassys/core';
import type { Id, ToolSetting } from '@embassys/storage';
import * as z from 'zod';
import { ApiError } from '../api.ts';
import { productViews, type ProductView } from '../connections-api.ts';
import { assistantsOf } from '../credentials.ts';
import { parseBody, parseValue } from '../errors.ts';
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
 * When this agent last used each kind of data on its person's own
 * accounts, by account, from the latest uses that went through.
 */
async function lastUses(s: Services, userId: Id<'user'>, clientIds: string[]) {
  const own = await s.storage
    .as(userId)
    .accessLog.page('owner', { counterpart: userId, outcomes: ['ok'], limit: 1000 });
  const last = new Map<string, Date>();
  for (const use of own) {
    const key = `own ${use.connectionId} ${kindOf(s, use.capability)}`;
    if (clientIds.includes(use.actor) && use.connectionId && !last.has(key)) last.set(key, use.at);
  }
  return last;
}

/** The tools of one kind of data on one account, as its connector has them. */
function toolsOn(s: Services, view: ProductView): Tool[] {
  return (s.registry.get(view.connection.connector)?.definition.capabilities ?? [])
    .filter((c) => c.kind === view.product.kind)
    .flatMap(toolsOf);
}

const strictness: Record<AgentAccessState, number> = { allowed: 0, ask: 1, blocked: 2 };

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
  clientId: string,
  settings: ToolSetting[],
  used: Map<string, Date>,
): OwnAccessOut {
  const { kind } = view.product;
  let state: AgentAccessState = 'allowed';
  for (const tool of toolsOn(s, view))
    if (tool.effect === 'read') {
      const on = stateOf(settings, clientId, view.connection.id, tool);
      if (strictness[on] > strictness[state]) state = on;
    }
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

export const dataAccessRoutes: RouteModule = (app, s) => {
  app.get('/v1/credentials/:id/data-access', async (c) => {
    const userId = userOf(c).userId;
    const { clientId, clientIds } = await ownAssistant(s, userId, c.req.param('id'));
    const [views, settings, used] = await Promise.all([
      connected(s, userId),
      s.storage.as(userId).permissions.toolSettings(clientId),
      lastUses(s, userId, clientIds),
    ]);
    return c.json({
      own: views.map((view) => ownItem(s, view, clientId, settings, used)),
      shared: [],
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
    const now = new Date();
    // Every tool of the kind, for every install of a local agent at once (D239).
    const state = body.state === 'allowed' ? null : body.state;
    for (const id of settingClientIds)
      for (const tool of toolsOn(s, view))
        await mine.setToolSetting(id, view.connection.id, tool.id, state, now);
    const [settings, used] = await Promise.all([
      mine.toolSettings(clientId),
      lastUses(s, userId, clientIds),
    ]);
    return c.json(ownItem(s, view, clientId, settings, used));
  });

  app.put('/v1/credentials/:id/data-access/shared/:person/:kind', async (c) => {
    await ownAssistant(s, userOf(c).userId, c.req.param('id'));
    throw new ApiError(
      410,
      'agent_settings_removed',
      'what others share has no agent settings: their permission alone decides',
    );
  });
};

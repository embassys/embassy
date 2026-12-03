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
import type {
  AgentAccessState,
  AgentAccountToolsOut,
  AgentKindToolsOut,
  OwnAccessOut,
} from '@embassys/contracts';
import { defaultOf, stateOf } from '@embassys/core';
import type { AssistantState, Id, ToolSetting } from '@embassys/storage';
import * as z from 'zod';
import { ApiError } from '../api.ts';
import {
  checkAuto,
  productViews,
  shownState,
  toolChoices,
  toolStateBody,
  type ProductView,
} from '../connections-api.ts';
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

const strictness: Record<AgentAccessState, number> = { allowed: 0, ask: 1, blocked: 2 };

/** A tool's setting as an app made before tools (D263) knows it: Auto (D264) asks it at times, so Ask. */
const older = (state: AssistantState): AgentAccessState => (state === 'auto' ? 'ask' : state);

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
  for (const tool of view.tools)
    if (tool.effect === 'read') {
      const on = older(stateOf(settings, clientId, view.connection.id, tool));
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

/** One kind of data on one account with each tool as this agent has it (D263). */
function kindTools(
  s: Services,
  view: ProductView,
  clientId: string,
  settings: readonly ToolSetting[],
): AgentKindToolsOut {
  const autoOn = s.value.autoApproval;
  return {
    connection_id: view.id,
    kind: view.product.kind,
    kind_name: kindName(s, view.product.kind),
    connector_slug: view.slug,
    tools: view.tools.map((tool) => ({
      id: tool.id,
      label: tool.label,
      effect: tool.effect,
      state: shownState(stateOf(settings, clientId, view.connection.id, tool), autoOn),
      default_state: shownState(defaultOf(settings, view.connection.id, tool), autoOn),
      override: settings.some(
        (x) =>
          x.clientId === clientId && x.connectionId === view.connection.id && x.tool === tool.id,
      ),
      // Embassy's own (D264): what it can be set to.
      choices: toolChoices(tool, autoOn),
    })),
  };
}

/** The person's connected accounts, each with its kinds of data, as this agent has them. */
function accountTools(
  s: Services,
  views: ProductView[],
  clientId: string,
  settings: readonly ToolSetting[],
): AgentAccountToolsOut[] {
  const accounts = new Map<string, AgentAccountToolsOut>();
  for (const view of views) {
    const key = view.connection.id;
    if (!accounts.has(key))
      accounts.set(key, {
        account: view.connection.label,
        provider:
          s.registry.get(view.connection.connector)?.definition.displayName ??
          view.connection.connector,
        kinds: [],
      });
    accounts.get(key)!.kinds.push(kindTools(s, view, clientId, settings));
  }
  return [...accounts.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.account.localeCompare(b.account),
  );
}

export const dataAccessRoutes: RouteModule = (app, s) => {
  // What one of the person's agents may do with each tool on each of their
  // accounts (D263): one section per account, its kinds of data inside.
  app.get('/v1/credentials/:id/tools', async (c) => {
    const userId = userOf(c).userId;
    const { clientId } = await ownAssistant(s, userId, c.req.param('id'));
    const [views, settings] = await Promise.all([
      connected(s, userId),
      s.storage.as(userId).permissions.toolSettings(clientId),
    ]);
    return c.json({ accounts: accountTools(s, views, clientId, settings) });
  });

  // One tool on one kind of data on one account for this agent; null takes
  // its own setting off, so the setting for all agents applies.
  app.put('/v1/credentials/:id/tools/:connection/:tool', async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, toolStateBody);
    const { clientId, settingClientIds } = await ownAssistant(s, userId, c.req.param('id'));
    const view = (await connected(s, userId)).find((v) => v.id === c.req.param('connection'));
    if (!view)
      throw new ApiError(404, 'connector_not_found', 'no such kind of data on your accounts');
    const tool = view.tools.find((t) => t.id === c.req.param('tool'));
    if (!tool) throw new ApiError(404, 'tool_not_found', 'no such tool on this connection');
    checkAuto(body.state, tool, s.value.autoApproval);
    const mine = s.storage.as(userId).permissions;
    const now = new Date();
    // Every install of a local agent at once (D239).
    for (const id of settingClientIds)
      await mine.setToolSetting(id, view.connection.id, tool.id, body.state, now);
    return c.json(kindTools(s, view, clientId, await mine.toolSettings(clientId)));
  });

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
      for (const tool of view.tools)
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

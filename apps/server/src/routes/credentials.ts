/**
 * The client API's `/v1/credentials`: the assistants a person let in, disconnecting
 * one and allowing it again, the events each one is subscribed to, and
 * `/auth/delegations`, where the apps allow one again. See `../credentials.ts`.
 */
import type { Context } from 'hono';
import { csrf } from 'hono/csrf';
import * as z from 'zod';
import { ApiError, apiError } from '../api.ts';
import { assistantMaker } from '../assistant-maker.ts';
import { agentsOf, agentWith, credentialId, type Agent } from '../credentials.ts';
import { parseBody, parseQuery } from '../errors.ts';
import { requireUser, userOf, type Env } from '../principal.ts';
import type { RouteModule } from '../services.ts';
const listQuery = z.object({ include_revoked: z.enum(['true', 'false']).optional() });
const delegationBody = z.strictObject({
  client_id: z.string().min(1).max(2048),
  name: z.string().min(1).max(120),
});

export const credentialRoutes: RouteModule = (
  app,
  { auth, storage, publicUrl, questions, events },
) => {
  /**
   * The client API's `CredentialOut` for one agent, as its listed
   * registration (D239): its last use by any of them, and since when it
   * was let in by any; `agent_id`, `agent_maker` (who makes it, as on a
   * request, D142, D257) and `takes_questions` (any registration subscribed
   * to `question.asked`, D259) are Embassy's own.
   */
  async function render(agent: Agent, lastUses: Map<string, Date>, listening: Set<string>) {
    const { listed } = agent;
    const lastUsedAt = agent.registrations
      .map((r) => lastUses.get(r.clientId))
      .filter((at): at is Date => at !== undefined)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    return {
      id: listed.credentialId,
      name: (await auth.accounts.clientName(listed.clientId)) ?? 'An assistant',
      kind: 'mcp_client',
      client_id: listed.clientId,
      key_prefix: null,
      last_used_at: lastUsedAt?.toISOString() ?? null,
      expires_at: null,
      revoked_at: listed.revokedAt?.toISOString() ?? null,
      created_at: agent.createdAt.toISOString(),
      agent_id: agent.agentId,
      agent_maker: assistantMaker(
        listed.clientId,
        await auth.accounts.clientRedirects(listed.clientId).catch(() => null),
        null,
      ),
      takes_questions: agent.registrations.some((r) => !r.revokedAt && listening.has(r.clientId)),
    };
  }

  /**
   * The signed-in person's agent named by the path, by the id of any of its
   * registrations, so an earlier one's links still lead to it (D239); or a
   * 404 with `notFound`.
   */
  async function own(c: Context<Env>, notFound: string) {
    const user = userOf(c);
    const agent = agentWith(await agentsOf(auth, storage, user.userId), {
      credentialId: c.req.param('id') ?? '',
    });
    if (!agent) throw new ApiError(404, 'credential_not_found', notFound);
    return { user, agent, consent: agent.listed.consent };
  }

  // One row per agent, not per registration (D239).
  app.get('/v1/credentials', async (c) => {
    const user = userOf(c);
    const query = parseQuery(c, listQuery);
    const [agents, lastUses, listening] = await Promise.all([
      agentsOf(auth, storage, user.userId),
      storage.as(user.userId).accessLog.lastUses(),
      questions.listening(user.userId),
    ]);
    // Disconnected ones are listed unless left out, as installed apps expect.
    const listed =
      query.include_revoked === 'false' ? agents.filter((a) => !a.listed.revokedAt) : agents;
    return c.json(await Promise.all(listed.map((agent) => render(agent, lastUses, listening))));
  });

  // Disconnecting keeps the consent, so the access log and permissions still
  // name the assistant; its tokens stop working (`createMcpAuth`), for good,
  // so its keys go with what was locked to them (D203). Every registration
  // of the agent goes, so none it replaced works on unseen (D239).
  app.delete('/v1/credentials/:id', async (c) => {
    const { user, agent } = await own(c, 'no such credential');
    const now = new Date();
    for (const { clientId } of agent.registrations) {
      await storage.as(user.userId).assistantCredentials.revoke(clientId, now);
      await storage.system.agentKeys.remove(user.userId, clientId);
    }
    return c.body(null, 204);
  });

  // Embassy's own (D160): what the assistant asked to be told of, live
  // subscriptions only, newest first, and stopping one. A subscription names
  // a request or a read or write of the assistant's, never what it read.
  app.get('/v1/credentials/:id/subscriptions', async (c) => {
    const { user, consent } = await own(c, 'no such assistant');
    const subscriptions = await storage.system.mcpSubscriptions.list(
      user.userId,
      consent.clientId,
      new Date(),
    );
    return c.json(
      // Subscriptions to the question events only while questions are on (D260).
      subscriptions
        .filter((s) => events.offers(s.eventName))
        .map((s) => ({
          id: s.id,
          event: s.eventName,
          resource_id: s.resourceId,
          callback_host: new URL(s.callbackUrl).host,
          created_at: s.createdAt.toISOString(),
          expires_at: s.expiresAt.toISOString(),
        })),
    );
  });

  app.delete('/v1/credentials/:id/subscriptions/:subscription', async (c) => {
    const { user, consent } = await own(c, 'no such assistant');
    const now = new Date();
    const id = c.req.param('subscription');
    const live = await storage.system.mcpSubscriptions.list(user.userId, consent.clientId, now);
    const found = live.find((s) => s.id === id);
    if (!found) return apiError(c, 404, 'subscription_not_found', 'no such subscription');
    await storage.system.mcpSubscriptions.stop(found.id, now);
    return c.body(null, 204);
  });

  // Only its owner, signed in, can allow it again; an assistant that works is
  // left as it is.
  // The agent as it is listed: an earlier registration it replaced stays
  // disconnected; every install of a local agent is allowed (D239).
  app.post('/v1/credentials/:id/allow', async (c) => {
    const { user, agent, consent } = await own(c, 'no such assistant');
    const mine = storage.as(user.userId);
    // A local agent's installs all work again; a remote one's replaced ones stay off.
    for (const r of agent.local ? agent.registrations : [agent.listed])
      await mine.assistantCredentials.allow(r.clientId);
    const [agents, lastUses, listening] = await Promise.all([
      agentsOf(auth, storage, user.userId),
      mine.accessLog.lastUses(),
      questions.listening(user.userId),
    ]);
    return c.json(
      await render(agentWith(agents, { clientId: consent.clientId })!, lastUses, listening),
    );
  });

  // The apps allow an assistant again here. An assistant gets in by
  // signing in once itself, so one this person never let in is not created;
  // and its name is the one it registered, so `name` is not kept.
  // Same origin only, as /v1: a browser's session can call it too.
  app.use('/auth/delegations', csrf({ origin: publicUrl }));
  app.post('/auth/delegations', requireUser(), async (c) => {
    const user = userOf(c);
    const body = await parseBody(c, delegationBody);
    const consent = (await auth.accounts.consents(user.userId)).find(
      (consent) => consent.clientId === body.client_id,
    );
    if (!consent) return apiError(c, 404, 'credential_not_found', 'no such assistant');
    await storage.as(user.userId).assistantCredentials.allow(consent.clientId);
    return c.json(
      { credential_id: await credentialId(consent.id), client_id: consent.clientId },
      201,
    );
  });
};

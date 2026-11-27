/**
 * The federation's calls to this server, each signed and checked by
 * `federationSigned` before its route runs:
 *
 * - from Embassys' tenant portal, through central: its old push of Public or
 *   Private and sign-up approval (`PUT /federation/v1/admin/settings`), which
 *   changes nothing since the admin page sets both (D162), the people with an
 *   account here (`GET /federation/v1/admin/users`, ID, username, when they
 *   joined and status: active, pending or suspended, never anything else) and
 *   approving or declining someone waiting. The
 *   signature covers the full target, checked against this server's own
 *   address, so a call central signed for another server is refused here.
 *   Central also reads how many people and guests have an account here
 *   (`GET /federation/v1/admin/stats`, counts only, D144);
 * - from another server, asking a person here (`POST
 *   /federation/v1/tools/{tool}`): it
 *   runs as an ordinary tool call from the asker's stand-in, so the request,
 *   approval, review and result are decided and kept here, and the answer goes
 *   back as the tool's structured answer, or `{error}` with the tool's own
 *   words when it refused. See `../cross-server.ts` for the asker's side.
 *   The deployment's limiter is asked first
 *   (`federation`, D131), before the stand-in or anything else is written;
 *   a refusal answers 429 `{error: 'rate_limited', retry_after}`.
 */
import { isStandIn } from '@embassys/auth';
import { validName } from '@embassys/central';
import type { CallToolResult } from '@embassys/mcp';
import { AccessError, throttled } from '@embassys/core';
import * as z from 'zod';
import { apiError, decodeCursor, encodeCursor } from '../api.ts';
import { FEDERATED_TOOLS, REMOTE_CLIENT } from '../cross-server.ts';
import { FederationError, federationSigned } from '../federation-signed.ts';
import { parseId } from '@embassys/storage';
import type { RouteModule } from '../services.ts';
import { SOFTWARE_VERSION } from '../version.ts';

/** A person's status as the portal reads it, by where they stand with approval (D146). */
const STATUS = { active: 'active', pending: 'pending', declined: 'suspended' } as const;

/** People per page. */
export const PAGE = 100;
/** The largest signed body read. */
const MAX_BODY = 256 * 1024;
const FILTERS = { list: 'admin_users' };
const HANDLE = /^[a-z0-9_]{3,30}$/;

const portalSettings = z.strictObject({
  accepts_external: z.boolean(),
  signup_approval: z.enum(['auto', 'manual']),
});

export const federationRoutes: RouteModule = (app, s) => {
  const { federation, auth, storage, mcp, shouldThrottle, people, value } = s;
  const crossServer = s.crossServer;
  const { name, acceptsExternal } = crossServer;
  const fromCentral = federationSigned(federation, { from: 'central', maxBytes: MAX_BODY });
  const fromPeer = federationSigned(federation, { from: 'peer', maxBytes: MAX_BODY });

  // The owner sets Public or Private and sign-up approval on the admin page
  // now, and nowhere else (D162): a push from a central that still sends them
  // changes nothing and is answered with this server's own choices.
  app.put('/federation/v1/admin/settings', fromCentral, async (c) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(c.get('signedBody')));
    } catch {
      parsed = null;
    }
    if (!portalSettings.safeParse(parsed).success)
      return apiError(c, 422, 'validation_error', 'Invalid settings.');
    return c.json({
      accepts_external: acceptsExternal,
      signup_approval: value.federation?.signupApproval ?? 'auto',
    });
  });

  app.get('/federation/v1/admin/users', fromCentral, async (c) => {
    const after = await decodeCursor(c.req.query('cursor'), FILTERS, 2);
    // The accounts made here: placeholders and stand-ins don't exist on this server.
    const people = (await auth.accounts.list()).sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1),
    );
    const [afterTime, afterId] = after ?? [];
    const at = afterTime instanceof Date ? afterTime.getTime() : Number.NaN;
    const start = after
      ? people.findIndex((person) => {
          const time = person.createdAt.getTime();
          return time > at || (time === at && person.id > String(afterId));
        })
      : 0;
    const page = start < 0 ? [] : people.slice(start, start + PAGE);
    const more = start >= 0 && start + PAGE < people.length;
    const last = page.at(-1);
    return c.json({
      users: page.map((person) => ({
        id: person.id,
        username: person.username,
        created_at: person.createdAt.toISOString(),
        // Envoy's words: someone declined is suspended.
        status: STATUS[person.approval ?? 'active'],
      })),
      next_cursor: more && last ? await encodeCursor([last.createdAt, last.id], FILTERS) : null,
    });
  });

  // How many people have an account here, for Embassys' view of its servers (D144): counts only.
  app.get('/federation/v1/admin/stats', fromCentral, async (c) => {
    const accounts = await auth.accounts.list();
    const guests = accounts.filter((account) => account.guest).length;
    return c.json(
      { users: accounts.length - guests, guests, software_version: SOFTWARE_VERSION },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // The owner's decision on someone waiting (D146): approving lets them in,
  // declining keeps them out; approving someone declined lets them in too.
  app.post('/federation/v1/admin/users/:id/:decision{approve|decline}', fromCentral, async (c) => {
    const id = parseId('user', c.req.param('id'));
    const person = id ? await auth.accounts.find(id) : null;
    if (!id || !person || isStandIn(person)) return apiError(c, 404, 'user_not_found');
    const approve = c.req.param('decision') === 'approve';
    if (approve ? person.approval === null : person.approval !== 'pending')
      return apiError(c, 409, 'user_not_pending');
    await storage.accounts.setApproval(id, approve ? null : 'declined');
    return c.json({ id, status: approve ? 'active' : 'suspended' });
  });

  // Every answer to another server's call is signed with this server's key,
  // so the asker knows it came from here (D205).
  app.use('/federation/v1/tools/*', async (c, next) => {
    await next();
    if (!federation) return;
    const body = new Uint8Array(await c.res.clone().arrayBuffer());
    const headers = await federation.inbound.signAnswer(c.req.raw, body);
    const signed = new Response(body, c.res);
    for (const [name, value] of Object.entries(headers)) signed.headers.set(name, value);
    c.res = undefined;
    c.res = signed;
  });

  app.post('/federation/v1/tools/:tool', fromPeer, async (c) => {
    const principal = c.get('principal');
    const tenant = principal?.kind === 'peer' ? principal.tenant : '';
    if (tenant === name) throw new FederationError(400, 'same_tenant');
    // The admin's Public or Private (D162).
    if (!acceptsExternal) throw new FederationError(403, 'tenant_closed');
    const tool = c.req.param('tool');
    if (!FEDERATED_TOOLS.has(tool)) throw new FederationError(404, 'tool_not_federated');
    let handle: string, shown: string, assistantId: string, assistantName: string;
    let args: Record<string, unknown>;
    let childKey: string | null;
    try {
      const payload = JSON.parse(new TextDecoder().decode(c.get('signedBody'))) as Record<
        string,
        any
      >;
      const { requester, assistant, arguments: given, agent_key: sentKey } = payload;
      if (!given || typeof given !== 'object' || Array.isArray(given)) throw new TypeError();
      if (sentKey !== undefined && typeof sentKey !== 'string') throw new TypeError();
      childKey = sentKey ?? null;
      handle = String(requester.handle);
      shown = String(requester.display_name || '');
      assistantId = String(assistant.id);
      assistantName = String(assistant.name || '');
      args = { ...given };
    } catch {
      throw new FederationError(400, 'body_invalid');
    }
    const target = typeof args.target === 'string' ? args.target.replace(/^@/, '') : '';
    if (!HANDLE.test(handle) || !HANDLE.test(target))
      throw new FederationError(400, 'address_invalid');
    if (!validName(tenant) || !assistantId || assistantId.length > 200)
      throw new FederationError(400, 'body_invalid');
    const wait = await throttled(shouldThrottle, {
      kind: 'federation',
      server: tenant,
      handle,
      tool,
      target,
    });
    if (wait !== null)
      return c.json({ error: 'rate_limited', retry_after: wait }, 429, {
        'retry-after': String(wait),
        'cache-control': 'no-store',
      });
    // A stand-in is made only for a call that could ask someone here: a
    // new asker names nobody privately, so a target nobody has is refused
    // as the tool would refuse it, with nothing written (D133).
    const address = `${handle}@${tenant}`;
    if (!(await auth.accounts.byName(address)) && !(await people.find(target)))
      return c.json(
        { error: errorText(mcp.refusal(new AccessError('target_not_found', target))) },
        200,
      );
    const person = await auth.accounts.standIn(address, shown || handle);
    const assistant = await storage.system.remoteAssistants.ensure(
      person.id,
      assistantId,
      assistantName.slice(0, 80) || 'Assistant',
    );
    const clientId = `${REMOTE_CLIENT}${assistant.id}`;
    // The assistant's child key for this server (D204): its public half
    // stands for the assistant here, and it opens what a device locked to it.
    let agentKey: string | null = null;
    if (childKey) {
      agentKey =
        (await crossServer.agentKeys?.adopt({ userId: person.id, clientId }, childKey)) ?? null;
      if (!agentKey) throw new FederationError(400, 'body_invalid');
    }
    // Only people here: the owner's server never sends a call onward.
    const result = await mcp.call(
      { userId: person.id, clientId, agentKey },
      tool,
      { ...args, target },
      c.req.raw.signal,
    );
    if (!result) throw new FederationError(404, 'tool_not_federated');
    if (result.isError) return c.json({ error: errorText(result) }, 200);
    return c.json(result.structuredContent ?? {}, 200);
  });
};

/** A refused tool call's words, as the asker's server passes them on. */
function errorText(result: CallToolResult): string {
  const text = result.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join(' ')
    .trim();
  return text.slice(0, 2000) || 'tool_error';
}

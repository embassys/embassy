/**
 * Blocking and reporting (D144), for a person signed in to the web or phone
 * apps:
 *
 * - `GET`/`POST /v1/blocks`, `DELETE /v1/blocks/{user_id}`: Envoy's client
 *   API for blocking a person, by `handle` (a username here, or
 *   `handle@server` for someone on another server). Blocking answers who was
 *   blocked and what it ended; unblocking answers 204 whether or not there
 *   was a block, and restores nothing.
 * - `GET`/`POST /v1/blocks/servers`, `DELETE /v1/blocks/servers/{server}`:
 *   Embassy's own, blocking everyone on another server.
 * - `POST /v1/reports`: reports a person, a server or the person behind a
 *   request to Embassys, and blocks them too when asked.
 *
 * See `../blocks.ts` and `../reports.ts`.
 */
import { REPORT_CATEGORIES, validName } from '@embassys/central';
import { parseId, type Id } from '@embassys/storage';
import * as z from 'zod';
import { ApiError, apiError } from '../api.ts';
import type { BlockRefusal, Ended } from '../blocks.ts';
import { parseBody } from '../errors.ts';
import { userBrief } from '../permission-api.ts';
import { personOf } from '../people.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

const blockBody = z.strictObject({ handle: z.string().trim().min(1).max(200) });
const serverBody = z.strictObject({ server: z.string().trim().min(1).max(64) });
const reportBody = z
  .strictObject({
    handle: z.string().trim().min(1).max(200).optional(),
    server: z.string().trim().min(1).max(64).optional(),
    request_id: z.string().max(64).optional(),
    category: z.enum(REPORT_CATEGORIES),
    note: z.string().trim().max(1000).nullish(),
    block: z.boolean().default(false),
  })
  .refine((body) => [body.handle, body.server, body.request_id].filter(Boolean).length === 1, {
    message: 'name one of handle, server or request_id',
  });

const REFUSED: Record<BlockRefusal, [404 | 422, string]> = {
  user_not_found: [404, 'There is nobody with that username.'],
  self_block: [422, 'You can’t block yourself.'],
  server_invalid: [422, 'That isn’t a server’s name.'],
  own_server: [422, 'You can’t block your own server.'],
};

function refused(reason: BlockRefusal): ApiError {
  const [status, message] = REFUSED[reason];
  return new ApiError(status, reason, message);
}

/** What a block ended, in Envoy's words. */
function counts(ended: Ended) {
  return { grants_revoked: ended.grants, requests_withdrawn: ended.requests };
}

export const blockRoutes: RouteModule = (app, s) => {
  const { auth, blocks, reports, limits, permissions } = s;

  app.get('/v1/blocks', async (c) => {
    const { userId } = userOf(c);
    const { people } = await s.storage.system.blocks.list(userId);
    const found = await Promise.all(people.map(({ userId: id }) => auth.accounts.find(id)));
    return c.json(
      found
        .filter((account) => account !== null)
        .map((account) => userBrief(personOf(account), account.id))
        .sort((a, b) => a.handle.localeCompare(b.handle)),
    );
  });

  app.post('/v1/blocks', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, blockBody);
    await limits.check('block', userId);
    const done = await blocks.blockPerson(userId, body.handle);
    if ('refused' in done) throw refused(done.refused);
    await limits.add('block', userId);
    return c.json(
      { blocked: userBrief(personOf(done.person), done.person.id), ...counts(done.ended) },
      201,
    );
  });

  app.get('/v1/blocks/servers', async (c) => {
    const { userId } = userOf(c);
    const { servers } = await s.storage.system.blocks.list(userId);
    return c.json({
      servers: servers.map(({ server, createdAt }) => ({
        server,
        blocked_at: createdAt.toISOString(),
      })),
    });
  });

  app.post('/v1/blocks/servers', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, serverBody);
    await limits.check('block', userId);
    const done = await blocks.blockServer(userId, body.server);
    if ('refused' in done) throw refused(done.refused);
    await limits.add('block', userId);
    return c.json({ server: done.server, ...counts(done.ended) }, 201);
  });

  app.delete('/v1/blocks/servers/:server', async (c) => {
    await blocks.unblockServer(userOf(c).userId, c.req.param('server'));
    return c.body(null, 204);
  });

  app.delete('/v1/blocks/:id', async (c) => {
    const id = parseId('user', c.req.param('id'));
    if (!id) return apiError(c, 404, 'block_not_found', 'no such block');
    await blocks.unblockPerson(userOf(c).userId, id);
    return c.body(null, 204);
  });

  app.post('/v1/reports', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, reportBody);
    if (!reports.available)
      return apiError(
        c,
        503,
        'reports_unavailable',
        'This server hasn’t joined Embassys, so reports can’t reach it.',
      );
    let handle = body.handle ?? null;
    let capability: string | null = null;
    if (body.request_id) {
      // A request or permission the reporter is party to: the other person is reported.
      const id = parseId('permission', body.request_id);
      const view = id ? await permissions.get(userId, id) : null;
      const { permission } = view ?? {};
      if (!permission || permission.ownerId === permission.holderId)
        return apiError(c, 404, 'request_not_found', 'no such request');
      const otherId: Id<'user'> =
        permission.ownerId === userId ? permission.holderId : permission.ownerId;
      const other = await auth.accounts.find(otherId);
      if (!other?.username)
        return apiError(c, 404, 'user_not_found', 'The person behind this request is gone.');
      handle = other.username;
      capability = permission.capability;
    }
    await limits.check('report', userId);
    let reported;
    if (handle) {
      reported = await blocks.addressOf(handle);
      if (!reported)
        return apiError(c, 404, 'user_not_found', 'There is nobody with that username.');
      const me = await auth.accounts.find(userId);
      if (reported.server === s.crossServer.name && reported.handle === me?.username)
        return apiError(c, 422, 'self_report', 'You can’t report yourself.');
    } else {
      const server = body.server!.toLowerCase();
      if (!validName(server)) throw refused('server_invalid');
      reported = { server, handle: null };
    }
    const outcome = await reports.send(userId, reported, {
      category: body.category,
      note: body.note || null,
      capability,
    });
    if (!outcome.sent) {
      if (outcome.reason === 'tenant_not_found')
        return apiError(c, 404, 'server_not_found', 'There is no Embassys server with that name.');
      return apiError(
        c,
        503,
        'reports_unavailable',
        'Embassys couldn’t be reached. Try again in a moment.',
      );
    }
    await limits.add('report', userId);
    // Blocked once the report is in, so a report Embassys never got blocks nobody.
    let blocked = false;
    if (body.block) {
      const done = reported.handle
        ? await blocks.blockPerson(userId, handle!)
        : await blocks.blockServer(userId, reported.server);
      blocked = !('refused' in done);
    }
    return c.json({ report_id: outcome.id, duplicate: outcome.duplicate, blocked }, 202);
  });
};

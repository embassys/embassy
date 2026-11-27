/**
 * Setting a private nickname (`PUT /v1/access/nicknames/{target_id}` in the client API);
 * see `../nicknames.ts`.
 */
import * as z from 'zod';
import { apiError } from '../api.ts';
import { parseBody, parseValue, uuidOf } from '../errors.ts';
import { related } from '../nicknames.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

const labelBody = z.strictObject({
  nickname: z.string().trim().min(1).max(120).nullish(),
});

export const nicknameRoutes: RouteModule = (app, { storage }) => {
  app.put('/v1/access/nicknames/:id', async (c) => {
    const user = userOf(c);
    const target = parseValue(uuidOf('user'), c.req.param('id'));
    const body = await parseBody(c, labelBody);
    if (!(await related(storage, user.userId, target)))
      return apiError(c, 404, 'sharing_relationship_not_found');
    const nickname = body.nickname ?? null;
    await storage.as(user.userId).nicknames.set(target, nickname);
    return c.json({ nickname });
  });
};

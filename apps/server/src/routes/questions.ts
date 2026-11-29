/**
 * Embassy's own `/v1/questions` (D259): questions other people's agents, or
 * the person's own, ask their agents, which the person approves or denies
 * here before any agent sees them; and the questions their own agents asked,
 * with the answers, while the `agentQuestions` setting is on (D260). See
 * `../questions.ts`.
 */
import { parseId } from '@embassys/storage';
import * as z from 'zod';
import { ApiError, pageLimit } from '../api.ts';
import { parseQuery } from '../errors.ts';
import { userOf } from '../principal.ts';
import { QuestionDecisionRefusal } from '../questions.ts';
import type { RouteModule } from '../services.ts';

const listQuery = z.object({
  role: z.enum(['owner', 'asker']).optional(),
  status: z.enum(['pending', 'denied', 'sent', 'answered', 'undeliverable', 'expired']).optional(),
  limit: z.string().optional(),
});

/** An owner's decision refused, in the client API's envelope. */
function refusal(error: unknown): never {
  if (error instanceof QuestionDecisionRefusal)
    throw new ApiError(
      error.reason === 'question_not_found' ? 404 : 409,
      error.reason,
      error.message,
    );
  throw error;
}

export const questionRoutes: RouteModule = (app, { questions, value }) => {
  // Off, none of these is served (D260): `/v1/questions` is not found.
  if (!value.agentQuestions) return;
  // The person's questions: to their agents (`owner`, the default) or from theirs (`asker`).
  app.get('/v1/questions', async (c) => {
    const user = userOf(c);
    const query = parseQuery(c, listQuery);
    return c.json(
      await questions.list(user.userId, {
        role: query.role ?? 'owner',
        ...(query.status ? { status: query.status } : {}),
        limit: pageLimit(query.limit, 50, 100),
      }),
    );
  });

  app.get('/v1/questions/:id', async (c) => {
    const user = userOf(c);
    const id = parseId('question', c.req.param('id'));
    const question = id ? await questions.get(user.userId, id) : null;
    if (!question) throw new ApiError(404, 'question_not_found', 'No such question.');
    return c.json(question);
  });

  // Only the person whose agents are asked decides, once, while it waits.
  app.post('/v1/questions/:id/approve', async (c) => {
    const user = userOf(c);
    const id = parseId('question', c.req.param('id'));
    if (!id) throw new ApiError(404, 'question_not_found', 'No such question.');
    return c.json(await questions.approve(user.userId, id).catch(refusal));
  });

  app.post('/v1/questions/:id/deny', async (c) => {
    const user = userOf(c);
    const id = parseId('question', c.req.param('id'));
    if (!id) throw new ApiError(404, 'question_not_found', 'No such question.');
    return c.json(await questions.deny(user.userId, id).catch(refusal));
  });
};

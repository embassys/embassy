/** `revoke_grant`: ends a permission the user gave or received (a request is not a grant). */
import { AccessError } from '@embassys/core';
import { parseId } from '@embassys/storage';
import * as z from 'zod';
import { defineTool } from './tool.ts';

export const revokeGrant = defineTool({
  name: 'revoke_grant',
  title: 'End access',
  description:
    'Revoke a grant you gave or received. Ends that permission for all agents using it. ' +
    'Does not delete history. Returns the grant_id and its new status.',
  schema: z.object({
    grant_id: z.string().min(1).max(100).describe('The grant_id from list_grants.'),
    // Free text kept with the permission, the client API's `revoke_reason`.
    reason: z.string().nullish().describe("Why it is ending, kept with the permission's record."),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handle({ deps, caller }, { grant_id, reason }) {
    const id = parseId('permission', grant_id);
    if (!id) throw new AccessError('grant_not_found', 'no permission of yours has that ID');
    const ended = await deps.permissions.revoke(caller.userId, id, reason);
    const output = { grant_id: ended.id, status: ended.status };
    return {
      content: [{ type: 'text', text: `Ended: ${ended.status}.` }],
      structuredContent: output,
    };
  },
});

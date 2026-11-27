/** `get_record_details`: opens one record of a kept read in full (D37). */
import { AccessError } from '@embassys/core';
import { parseId } from '@embassys/storage';
import * as z from 'zod';
import { cardToolMeta } from '../cards.ts';
import { opensRecords } from '../registry.ts';
import { outcomeResult, unexpected } from '../results.ts';
import { defineTool } from './tool.ts';

export const recordDetails = defineTool({
  name: 'get_record_details',
  title: "Open a record's full content",
  description:
    'Load deferred content for a record in an already released page, such as an email body. ' +
    'Use its execution_id and zero-based record_index. Checks the same permission and exact saved ' +
    'record; cannot search another account or fetch arbitrary IDs. Repeated calls return the same ' +
    "record. Returns that record with its full content, such as an email's body.",
  schema: z.object({
    execution_id: z
      .string()
      .min(1)
      .max(100)
      .describe(
        'The execution_id of the released result the record is in, as a read tool returned it.',
      ),
    record_index: z
      .number()
      .int()
      .min(0)
      .max(99)
      .describe("Which record in that result's records, counting from 0."),
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  meta: cardToolMeta('Opening it…', 'Opened it'),
  // Served once a capability's records open in full.
  enabled: opensRecords,
  async handle({ deps, caller, request }, { execution_id, record_index }) {
    const id = parseId('execution', execution_id);
    if (!id) throw new AccessError('execution_not_found', 'no read of yours has that execution_id');
    try {
      const { capability, outcome } = await deps.permissions.details(
        { userId: caller.userId, clientId: caller.clientId, agentKey: caller.agentKey },
        id,
        record_index,
        { signal: request.mcpReq.signal },
      );
      return outcomeResult(deps.registry.capabilities().get(capability)!, {}, outcome, {
        callerId: caller.userId,
        links: deps.links,
        viewKind: deps.viewKind,
        presentation: deps.presentation,
      });
    } catch (error) {
      if (error instanceof AccessError) throw error;
      return unexpected('get_record_details', error);
    }
  },
});

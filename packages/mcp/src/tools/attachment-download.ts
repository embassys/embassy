/** `get_attachment_download`: a link to one attachment of a released email. */
import { AccessError } from '@embassys/core';
import { parseId } from '@embassys/storage';
import * as z from 'zod';
import { cardToolMeta } from '../cards.ts';
import { capabilitiesOf, hasFiles } from '../registry.ts';
import { attachmentResult, outcomeResult, unexpected } from '../results.ts';
import { defineTool } from './tool.ts';

const NAME = 'get_attachment_download';

export const attachmentDownload = defineTool({
  name: NAME,
  title: 'Download an email attachment',
  description:
    "Prepare a download for one attachment from a released email. Requires the owner's explicit " +
    'attachment_downloads permission; metadata permission alone is insufficient. ' +
    'Use the execution_id and zero-based record_index and attachment_index. ' +
    'Successful results return a 60-second download_url (for browsers), download_endpoint and ' +
    'download_token (for HTTP GET with X-Download-Token or the download_attachment tool), and ' +
    'an io.modelcontextprotocol/files download target. No provider IDs or URLs are accepted.',
  schema: z.object({
    execution_id: z
      .string()
      .min(1)
      .max(100)
      .describe(
        'The execution_id of the released result the record is in, as a read tool or get_record_details returned it.',
      ),
    record_index: z
      .number()
      .int()
      .min(0)
      .max(99)
      .describe("Which record in that result's records, counting from 0."),
    attachment_index: z
      .number()
      .int()
      .min(0)
      .max(99)
      .describe("Which of that email's attachments, counting from 0."),
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  meta: cardToolMeta('Getting the attachment…', 'Got the attachment'),
  // Served once a capability's records carry files.
  enabled: hasFiles,
  async handle({ deps, caller, request }, { execution_id, record_index, attachment_index }) {
    const id = parseId('execution', execution_id);
    if (!id) throw new AccessError('execution_not_found', 'no read of yours has that execution_id');
    try {
      const outcome = await deps.permissions.attachment(
        { userId: caller.userId, clientId: caller.clientId, agentKey: caller.agentKey },
        id,
        record_index,
        attachment_index,
        { signal: request.mcpReq.signal },
      );
      if (outcome.status === 'succeeded') return attachmentResult(outcome, deps.publicUrl);
      const read = capabilitiesOf(deps.registry).find((c) => c.keep?.files)!;
      // Waiting or refused, it is asked again with this tool and the same inputs.
      const again = outcome.status === 'pending_review' || outcome.status === 'rejected';
      return outcomeResult(again ? { ...read, toolName: NAME } : read, {}, outcome, {
        callerId: caller.userId,
        links: deps.links,
        viewKind: deps.viewKind,
        presentation: deps.presentation,
      });
    } catch (error) {
      if (error instanceof AccessError) throw error;
      return unexpected(NAME, error);
    }
  },
});

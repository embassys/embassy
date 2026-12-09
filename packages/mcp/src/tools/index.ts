/** The MCP server's tools: one per capability the connectors offer, then the helper tools. */
import type { ConnectorRegistry } from '@embassys/connector-sdk';
import { capabilitiesOf } from '../registry.ts';
import { failure } from '../results.ts';
import { actionTools, type CustomActions } from './actions.ts';
import { attachmentDownload } from './attachment-download.ts';
import { attachmentUpload } from './attachment-upload.ts';
import { capabilityTool } from './capability.ts';
import { downloadAttachment } from './download-attachment.ts';
import { listGrants } from './list-grants.ts';
import { recordDetails } from './record-details.ts';
import { revokeGrant } from './revoke-grant.ts';
import type { Tool } from './tool.ts';

export { actionTools, MAX_FOUND, type CustomAction, type CustomActions } from './actions.ts';
export { capabilitySchema, capabilityTool, runCapability } from './capability.ts';
export { QUESTION_TOOLS } from './questions.ts';
export {
  defineTool,
  type AccessQuery,
  type McpCaller,
  type McpDeps,
  type Tool,
  type ToolContext,
} from './tool.ts';

/** A custom capability's own tool (D211): it runs only on the caller's own accounts, never with a target. */
function ownAccountsOnly(tool: Tool): Tool {
  return {
    ...tool,
    async handle(ctx, args) {
      if (typeof (args as { target?: unknown }).target === 'string')
        return failure(
          "invalid_input: target: this tool runs only on the user's own accounts",
          'invalid_input',
        );
      return tool.handle(ctx, args);
    },
  };
}

/** The helpers, in the order they are listed. */
export const HELPER_TOOLS: Tool[] = [
  recordDetails,
  attachmentDownload,
  downloadAttachment,
  attachmentUpload,
  listGrants,
  revokeGrant,
] as Tool[];

/**
 * Every tool this server offers, in the order they are listed. With custom
 * actions (D208), their capabilities are not tools of their own; the three
 * action tools serve them, after the capabilities' tools.
 */
export function toolsFor(registry: ConnectorRegistry, actions?: CustomActions): Tool[] {
  const hidden = actions?.hidden ?? new Set<string>();
  const ownOnly = actions?.ownOnly ?? new Set<string>();
  return [
    ...capabilitiesOf(registry)
      .filter((capability) => !hidden.has(capability.id))
      .map((capability) =>
        ownOnly.has(capability.id)
          ? ownAccountsOnly(capabilityTool(capability))
          : capabilityTool(capability),
      ),
    ...(actions ? actionTools(actions) : []),
    ...HELPER_TOOLS,
  ].filter((tool) => tool.enabled?.(registry) ?? true);
}

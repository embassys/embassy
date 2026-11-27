/** `list_grants`: the access the user holds and has given, with its filters and paging. */
import type { Permissions, PermissionView } from '@embassys/core';
import * as z from 'zod';
import { personView } from '../results.ts';
import { defineTool, type AccessQuery, type McpCaller } from './tool.ts';

/** A permission's status as a grant: `active`, `revoked` or `expired`; null for a request. */
function grantStatusOf(view: PermissionView, now: Date): 'active' | 'revoked' | 'expired' | null {
  const { permission } = view;
  if (permission.status === 'revoked') return 'revoked';
  if (permission.status !== 'approved') return null;
  if (permission.validUntil && permission.validUntil <= now) return 'expired';
  return permission.once && permission.uses > 0 ? 'expired' : 'active';
}

/** The listing without the server's names: each permission by its capability, one page. */
export async function plainListing(
  permissions: Permissions,
  caller: McpCaller,
  query: AccessQuery,
): Promise<Record<string, unknown>> {
  const now = new Date();
  const { given, received } = await permissions.list(caller.userId);
  const views = (query.role === 'owner' ? given : received).filter((view) => {
    const status = grantStatusOf(view, now);
    return status !== null && (query.status === null || status === query.status);
  });
  const grants = await Promise.all(
    views.slice(0, query.limit).map(async (view) => {
      const { permission } = view;
      const mine = await permissions.forAssistant(permission, caller);
      return {
        grant_id: permission.id,
        status: grantStatusOf(view, now),
        template: permission.capability,
        purpose: permission.purpose,
        owner: personView(view.owner),
        requester: personView(view.holder),
        valid_until: permission.validUntil?.toISOString() ?? null,
        usable_by_this_agent: mine.usable,
        ...(query.role === 'requester' ? { this_assistant: mine.state } : {}),
      };
    }),
  );
  return { role: query.role, grants, saved_links: [], next_cursor: null };
}

export const listGrants = defineTool({
  name: 'list_grants',
  title: 'List access',
  description:
    'List permissions received or given. Search by target and template, inspect ' +
    'usable_by_this_agent, and follow next_cursor with the same filters. Returns grants (each ' +
    'permission with its owner and requester, template, terms and whether this assistant can ' +
    'use it), saved_links and next_cursor. Use a grant_id from it with revoke_grant.',
  // The filters, with their defaults.
  schema: z.object({
    role: z
      .enum(['requester', 'owner'])
      .default('requester')
      .describe(
        'requester lists what other people let your user use; owner lists what your user lets others use.',
      ),
    status: z
      .enum(['active', 'revoked', 'expired', 'suspended'])
      .nullable()
      .default('active')
      .describe('Only permissions in this state. null lists them all.'),
    target: z
      .string()
      .max(320)
      .nullish()
      .describe(
        'Only permissions with this person: their username, exact email address, private nickname or user:id.',
      ),
    template: z
      .string()
      .max(200)
      .nullish()
      .describe(
        'Only permissions for this template: its ref as a grant lists it (such as email.from@3).',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(25)
      .describe('How many permissions to return in this page.'),
    cursor: z
      .string()
      .max(4000)
      .nullish()
      .describe(
        'To read the next page: next_cursor from the previous result, with the same filters.',
      ),
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handle({ deps, caller }, args) {
    const query: AccessQuery = {
      role: args.role,
      status: args.status,
      target: args.target ?? null,
      template: args.template ?? null,
      limit: args.limit,
      cursor: args.cursor ?? null,
    };
    const output = deps.listAccess
      ? await deps.listAccess(caller, query)
      : await plainListing(deps.permissions, caller, query);
    const count = (output.grants as unknown[]).length;
    return {
      content: [
        {
          type: 'text',
          text: `${count} ${query.role === 'owner' ? 'given' : 'received'}. Manage them at ${deps.links.access(query.role)}.`,
        },
        { type: 'text', text: JSON.stringify(output) },
      ],
      structuredContent: output,
    };
  },
});

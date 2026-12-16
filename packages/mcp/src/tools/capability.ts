/**
 * One tool per connector capability, named by `capability.toolName`, so a new
 * connector or capability needs no change here. Every call goes through
 * `Permissions`; where the client can ask, the user's own decision is put in
 * front of them (`interact.ts`).
 */
import { parseId, type Id } from '@embassys/storage';
import type { Capability } from '@embassys/connector-sdk';
import { AccessError, backoffMs } from '@embassys/core';
import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
} from '@modelcontextprotocol/server';
import * as z from 'zod';
import { cardToolMeta } from '../cards.ts';
import { TOOL_DESCRIPTION_SUFFIX } from '../copy.ts';
import * as interact from '../interact.ts';
import { outcomeResult, refused, unexpected, withContinuation } from '../results.ts';
import { defineTool, type McpCaller, type McpDeps, type Tool } from './tool.ts';

/** Added to every tool besides its own inputs. */
const callArguments = {
  target: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe(
      'Leave out for the user\'s own data: "my last 3 emails" is {} with no target. ' +
        "Never the user's own name, email address or username. " +
        'Set only for someone else: their exact email address or username on this server, such as sam@example.com or sam. ' +
        'Someone on another Embassys server is username@server, such as ann@acme. ' +
        "For a read, a share link someone sent the user, or a saved link's target from list_grants (link:<id>), reads exactly what its owner shared, with its own inputs.",
    ),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .optional()
    .describe('One sentence the person reads when asked, saying why the user wants this.'),
  expires_at: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('When the user wants this access to end, if asking for it. The person decides.'),
  request_id: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'request_id from an earlier waiting answer: only follow that request (waiting, the result, or how it ended); never ask again.',
    ),
};

/** Added to every write: reads cover every account, so only a write names one. */
const writeArguments = {
  ...callArguments,
  account: z
    .string()
    .min(1)
    .max(320)
    .optional()
    .describe(
      "Which of the person's accounts to act from, when the permission covers several: one of the " +
        'labels or account_ids an account_required answer lists. Leave it out otherwise.',
    ),
};

/** A capability's tool inputs: its own, and the ones every call takes. */
export function capabilitySchema(capability: Capability<unknown>): z.ZodObject {
  // safeExtend keeps a capability's own cross-field checks (write_doc's).
  return capability.input.safeExtend(capability.effect === 'read' ? callArguments : writeArguments);
}

/** The tool that serves `capability`. */
export function capabilityTool(capability: Capability<unknown>): Tool {
  const read = capability.effect === 'read';
  return defineTool({
    name: capability.toolName,
    title: capability.title,
    description: `${capability.description}${TOOL_DESCRIPTION_SUFFIX}`,
    schema: capabilitySchema(capability),
    annotations: {
      // A read may ask another person for access (`target`), which sends them a
      // request, so no capability's tool is read-only; only writes change data (D285).
      readOnlyHint: false,
      destructiveHint: !read,
      // Asking again with the same inputs never reads or writes twice.
      idempotentHint: true,
      openWorldHint: true,
    },
    meta: cardToolMeta(`${capability.title}…`, capability.title),
    target: (args) => (typeof args.target === 'string' ? args.target : null),
    async handle({ deps, caller, request }, args) {
      // A person on another server: their server decides and answers.
      const forwarded = await deps.remote?.(caller, capability.toolName, args);
      return forwarded ?? act(deps, capability, caller, args, request);
    },
  });
}

/**
 * Runs a tool for its caller and, where their client can ask, puts the user's
 * own decision in front of them: which account an action uses, or the page to
 * approve or confirm what they set to ask them first. See `interact.ts`.
 */
async function act(
  deps: McpDeps,
  capability: Capability<unknown>,
  caller: McpCaller,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<CallToolResult | InputRequiredResult> {
  const signal = ctx.mcpReq.signal;
  const { result, fresh, choices } = await attempt(deps, capability, caller, args, signal);
  const output = (result.structuredContent ?? {}) as Record<string, unknown>;
  const accounts = choices ?? [];
  const destField = accounts.find((a) => a.destination_field)?.destination_field;
  const needsChoice =
    output.status === 'account_required' &&
    accounts.length > 1 &&
    (!args.account || (destField !== undefined && !args[destField]));
  if (needsChoice) {
    if (!interact.canAsk(ctx, 'form')) return result;
    if (!interact.answered(ctx, interact.ACCOUNT))
      return interact.accountQuestion(
        typeof args.target === 'string' ? args.target : null,
        accounts,
      );
    const chosen = interact.chosenAccount(ctx, accounts);
    // Repeated with the account (and destination, if any) named, as the agent would; the continuation carries it too.
    if (!chosen) return result;
    const nextArgs: Record<string, unknown> = {
      ...args,
      account: chosen.account_id,
      ...(chosen.destination_field && chosen.destination_id
        ? { [chosen.destination_field]: chosen.destination_id }
        : {}),
    };
    return runCapability(deps, capability, caller, nextArgs, signal);
  }
  // Only what this call brought about, or the retry that carries the answer
  // to it: a call that checks on it again must not open the same question.
  if (!fresh && !interact.answered(ctx, interact.OPEN)) return result;
  const page =
    output.status === 'waiting' && typeof output.approve_url === 'string'
      ? { url: output.approve_url, id: output.request_id, words: 'Approve this request' }
      : output.status === 'pending_review' && output.checked_by === 'you'
        ? { url: output.review_url, id: output.review_id, words: 'Confirm this write' }
        : null;
  const pageId = parseId(['permission', 'action', 'execution'], page?.id);
  if (!page || typeof page.url !== 'string' || !pageId) return result;
  if (!interact.canAsk(ctx, 'url')) return result;
  if (!interact.answered(ctx, interact.OPEN))
    return interact.openQuestion(
      `${page.words}: you set this assistant to ask you first.`,
      page.url,
    );
  // They opened the page: hold the call while they decide, then answer it,
  // following the request so that a decline is never asked again.
  if (!interact.opened(ctx) || !(await decided(deps, caller, pageId, signal))) return result;
  return runCapability(
    deps,
    capability,
    caller,
    { ...args, request_id: output.request_id },
    signal,
  );
}

/**
 * Waits up to `waitMs` for the user's own decision on `id`, checking as a
 * held call does (D135); true once there is one.
 */
async function decided(
  deps: McpDeps,
  caller: McpCaller,
  id: Id<'permission' | 'action' | 'execution'>,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + deps.waitMs;
  for (let round = 0; !signal.aborted; round++) {
    if (!(await deps.permissions.undecided(caller.userId, id))) return true;
    if (Date.now() >= deadline) return false;
    if (round === 0 && !(await deps.mayHold(caller))) return false;
    await deps.decisions.waitFor(id, { pollMs: backoffMs(round), deadline, signal });
  }
  return false;
}

/** Runs a capability's tool for `caller` with arguments already checked, and answers as the tool does. */
export async function runCapability(
  deps: McpDeps,
  capability: Capability<unknown>,
  caller: McpCaller,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  return (await attempt(deps, capability, caller, args, signal)).result;
}

/** Runs a tool; `fresh` when this call asked or held something new rather than following it. */
async function attempt(
  deps: McpDeps,
  capability: Capability<unknown>,
  caller: McpCaller,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  result: CallToolResult;
  fresh: boolean;
  choices?: interact.AccountChoice[] | undefined;
}> {
  const { target, account, purpose, expires_at, request_id, ...input } = args;
  try {
    const outcome = await deps.permissions.call({
      caller: { userId: caller.userId, clientId: caller.clientId, agentKey: caller.agentKey },
      target: typeof target === 'string' ? target : undefined,
      capability: capability.id,
      input,
      account: typeof account === 'string' ? account : undefined,
      purpose: typeof purpose === 'string' ? purpose : undefined,
      expiresAt: typeof expires_at === 'string' ? new Date(expires_at) : undefined,
      requestId: typeof request_id === 'string' ? request_id : undefined,
      signal,
    });
    return {
      result: withContinuation(
        outcomeResult(capability, input, outcome, {
          callerId: caller.userId,
          links: deps.links,
          publicUrl: deps.publicUrl,
          viewKind: deps.viewKind,
          presentation: deps.presentation,
        }),
        capability.toolName,
        args,
      ),
      fresh: 'created' in outcome && outcome.created,
    };
  } catch (error) {
    if (error instanceof AccessError)
      return { result: refused(error, deps.links), fresh: false, choices: error.accounts };
    return { result: unexpected(capability.toolName, error), fresh: false };
  }
}

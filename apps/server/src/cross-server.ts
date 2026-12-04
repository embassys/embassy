/**
 * People on other Embassys servers asking people here, and people here asking
 * them, over the `embassys-tenant/1` federation protocol. Calls go straight
 * from server to server, signed with each
 * server's key; central only says where a server is and which keys are its.
 *
 * - The owner's side: `POST /federation/v1/tools/{tool}`, signed by the asking
 *   server, names the person asking and their assistant there and carries the
 *   tool's own arguments with `target` naming someone here by username. It runs
 *   as an ordinary tool call from the asker's stand-in (`standIn`), so the
 *   request, approval, review and result are decided and kept here, and the
 *   answer goes back as the tool's structured answer, or `{error}` with the
 *   tool's own words when it refused.
 * - The asker's side: a tool called with `target` `ann@acme` looks `acme` up
 *   in the directory, sends the call there and passes its answer back, with
 *   `target` kept as `ann@acme` so following the request comes back through here.
 *
 * Refusals on the wire are the protocol's `{error: reason}`, so any server
 * speaking it can ask this one (docs/compatibility.md). The owner's side is
 * `./routes/federation.ts`.
 */
import { type EmbassyAuth } from '@embassys/auth';
import { CentralError, parseAddress, type Federation } from '@embassys/central';
import type { AgentKeys } from '@embassys/core';
import type { CallToolResult, McpCaller } from '@embassys/mcp';
import type { Id, Storage } from '@embassys/storage';

/**
 * The tools a person on another server may call here: the action tools, whose
 * every use is a request the owner approves or a permission they gave.
 */
export const FEDERATED_TOOLS: ReadonlySet<string> = new Set([
  'read_email',
  'send_email',
  'read_calendar',
  'write_calendar',
  'read_location',
  'read_doc',
  'write_doc',
]);
/** The client ID a call from another server runs under: `remote:` and the remote assistant's ID. */
export const REMOTE_CLIENT = 'remote:';

export interface CrossServerDeps {
  /** Null while this server has not joined the federation. */
  federation: Federation | null;
  /** This server's name in the directory; null when not federated. */
  name: string | null;
  /** The owner's Public (true) or Private choice on central's portal. */
  acceptsExternal: boolean;
  auth: EmbassyAuth;
  storage: Storage;
  /**
   * Assistants' keys (D198): a child key for the server asked goes with each
   * call, and one sent here stands for the asker's assistant (D204).
   */
  agentKeys?: Pick<AgentKeys, 'child' | 'adopt'>;
  /** Whether a block stands between someone here and a person on another server (D144). */
  blockedOut?: (
    callerId: Id<'user'>,
    address: { handle: string; tenant: string },
  ) => Promise<boolean>;
}

function refusal(reason: string, message: string, retryAfter?: number): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      error: reason,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
  };
}

/** The address a target names when it is a person on another server; null otherwise. */
export function remoteAddress(target: unknown, own: string | null) {
  if (typeof target !== 'string' || !target.replace(/^@/, '').includes('@')) return null;
  const address = parseAddress(target);
  if (!address?.tenant || address.tenant === own) return null;
  return address as { handle: string; tenant: string };
}

/**
 * The asker's side: sends a tool call whose target is on another server there,
 * and returns its answer; null when the target is someone here.
 */
export function forwarder({ federation, name, auth, blockedOut, agentKeys }: CrossServerDeps) {
  return async (
    caller: McpCaller,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult | null> => {
    const address = remoteAddress(args.target, name);
    if (!address) return null;
    if (args.attachments !== undefined || args.attachment_ids !== undefined)
      return refusal('attachments_not_federated', 'Attachments cannot be sent across servers yet.');
    const target = `${address.handle}@${address.tenant}`;
    if (!federation)
      return refusal('federation_unavailable', "This server can't ask other servers yet.");
    // Blocked here, by either side: never sent (D144).
    if (await blockedOut?.(caller.userId, address))
      return refusal('blocked', `You blocked ${target} or their server. Unblock them to ask.`);
    let entry;
    try {
      entry = await federation.central.lookup(address.tenant);
    } catch {
      return refusal(
        'tenant_unreachable',
        "Embassys couldn't be reached to find that server; try again.",
      );
    }
    if (!entry)
      return refusal('tenant_not_found', `There is no Embassys server called ${address.tenant}.`);
    // Below central's minimum version, other servers refuse it, and it them (D147).
    if (entry.status === 'outdated')
      return refusal(
        'tenant_outdated',
        `${address.tenant} runs an outdated version of Embassy and can't be asked until its admin updates it.`,
      );
    if (entry.status !== 'active')
      return refusal('tenant_unavailable', `${address.tenant} isn't available right now.`);
    const own = name ? await federation.central.lookup(name).catch(() => null) : null;
    if (own?.status === 'outdated')
      return refusal(
        'server_outdated',
        "This server runs an outdated version of Embassy, so other servers refuse it. Ask this server's admin to update it.",
      );
    if (!entry.tenant.acceptsExternal)
      return refusal(
        'tenant_closed',
        `${address.tenant} doesn't accept requests from other servers.`,
      );
    const asker = await auth.accounts.find(caller.userId);
    if (!asker?.username || !asker.usernameConfirmed)
      return refusal(
        'handle_required',
        'Choose your username before asking people on other servers.',
      );
    const assistantName =
      caller.clientId === 'app' ? 'Embassy' : await auth.accounts.clientName(caller.clientId);
    const call = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    // A key for that server only, from the one the assistant's token carries,
    // so a device there can lock an account to it (D204).
    const agentKey = caller.agentKey
      ? await agentKeys?.child(
          caller.agentKey,
          { userId: caller.userId, clientId: caller.clientId },
          address.tenant,
        )
      : null;
    let response: Response;
    try {
      response = await federation.peers.call(address.tenant, `/federation/v1/tools/${tool}`, {
        method: 'POST',
        body: {
          requester: { handle: asker.username, display_name: asker.name },
          assistant: { id: caller.clientId, name: assistantName ?? 'Assistant' },
          arguments: { ...call, target: address.handle },
          ...(agentKey ? { agent_key: agentKey } : {}),
        },
      });
    } catch (error) {
      // Its key is not the one first seen, or its answer is not signed by it (D205).
      if (error instanceof CentralError && error.reason === 'server_key_changed')
        return refusal(
          error.reason,
          `${address.tenant}'s key changed, so this server stopped trusting it. Ask this server's admin to check it.`,
        );
      if (error instanceof CentralError && error.reason.startsWith('answer_'))
        return refusal(
          error.reason,
          `${address.tenant}'s answer wasn't signed by it, so it was not used. Ask this server's admin to check it.`,
        );
      return refusal(
        'tenant_unreachable',
        `${address.tenant} didn't answer; try again in a moment.`,
      );
    }
    let answer: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        answer = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: refused by its status below.
    }
    if (response.status !== 200 || 'error' in answer) {
      const reason = typeof answer.error === 'string' ? answer.error : String(response.status);
      // The owner's tool refused, in its own words.
      if (response.status === 200) return refusal('tool_error', reason);
      // Held back by that server's limiter: when to try again, as a limit here says it.
      if (reason === 'rate_limited') {
        const retryAfter = Math.max(1, Math.ceil(Number(answer.retry_after) || 60));
        return refusal(
          reason,
          `${address.tenant} is busy. Try again in ${retryAfter} seconds.`,
          retryAfter,
        );
      }
      return refusal(reason, `${address.tenant} refused this request.`);
    }
    return remoteResult(answer, target);
  };
}

/** The owner's answer, made to come back here when followed. */
function remoteResult(answer: Record<string, unknown>, target: string): CallToolResult {
  const continuation = answer.continuation as { arguments?: unknown } | undefined;
  if (continuation?.arguments && typeof continuation.arguments === 'object')
    (continuation.arguments as Record<string, unknown>).target = target;
  const owner = answer.owner as { handle?: unknown } | undefined;
  if (owner && typeof owner === 'object' && owner.handle) owner.handle = target;
  const said = [answer.message, answer.next_step].filter((s) => typeof s === 'string').join(' ');
  return {
    content: [
      ...(said ? [{ type: 'text' as const, text: said }] : []),
      { type: 'text', text: JSON.stringify(answer) },
    ],
    structuredContent: answer,
  };
}

/**
 * Each of a person's agents on their own data (D263): Allowed, Ask each
 * time or Blocked per tool on each account, the agent's own setting else
 * the person's for all their agents; and carrying over what was set before,
 * per permission (D187's carry) and per kind of data and account. The
 * settings apply on every path through the gate (`./gate.ts`). What someone
 * else shares has no agent settings: their permission alone decides.
 */
import type {
  AssistantState,
  Id,
  OwnAccessKey,
  Permission,
  SharedAccessKey,
  ToolSettingKey,
} from '@embassys/storage';
import type { Gate, Limit } from './gate.ts';
import { ownLimit } from './gate.ts';
import { requestInput } from './policy/rules.ts';
import type { Clock } from './shared.ts';
import { before, toolFor, type Tool } from './tools.ts';
import type { PermissionsOptions } from './types.ts';

type Restriction = Exclude<AssistantState, 'allowed'>;

/** Whether a permission still applies at `now`: approved, not ended, not a spent one-time use. */
function live(p: Permission, now: Date): boolean {
  return (
    p.status === 'approved' && !(p.validUntil && p.validUntil <= now) && !(p.once && p.uses > 0)
  );
}

/** Keeps the more restrictive of two settings for one key: Blocked over Ask me. */
function restrict<K extends object>(
  rows: Map<string, K & { state: Restriction }>,
  key: K,
  state: Restriction,
): void {
  const id = JSON.stringify(key);
  if (rows.get(id)?.state !== 'blocked') rows.set(id, { ...key, state });
}

export class AgentAccess {
  private readonly options: Pick<PermissionsOptions, 'store' | 'connections'>;
  private readonly gate: Gate;
  private readonly clock: Clock;

  constructor(
    options: Pick<PermissionsOptions, 'store' | 'connections'>,
    gate: Gate,
    clock: Clock,
  ) {
    this.options = options;
    this.gate = gate;
    this.clock = clock;
  }

  /**
   * Each of these of the holder's agents' limit on one of their own
   * permissions, for the tool it was approved for, from their settings
   * (D263); an agent missing from the map is Allowed. Someone else's
   * permission has none.
   */
  async limitsOn(permission: Permission, clientIds: string[]): Promise<Map<string, Limit>> {
    const found = new Map<string, Limit>();
    if (permission.ownerId !== permission.holderId) return found;
    const capability = this.gate.capabilityOf(permission.capability);
    if (!capability) return found;
    const tool = toolFor(capability, requestInput(capability, permission.terms));
    const settings = await this.options.store.toolSettings(permission.holderId);
    for (const clientId of clientIds) {
      const limit = ownLimit(permission, tool, settings, clientId);
      if (limit) found.set(clientId, limit);
    }
    return found;
  }

  /**
   * Carries what was set on each permission before D187 over to the new
   * settings, opening nothing up. On one's own permission, Blocked or Ask me
   * becomes that on each account it covers, and Allowed on some accounts
   * becomes Blocked on the others. On someone else's, Blocked or Ask me
   * becomes that on what that person shares of its kind of data; Allowed on
   * some accounts was never taken there (the client API refused it), so
   * there is nothing to carry. Where two disagree the more restrictive
   * stands (Blocked over Ask me). Only live permissions count; one whose
   * capability no connector serves now waits for a later start. The
   * per-permission rows stay, marked, for a server rolled back. Returns how
   * many it carried.
   */
  async carry(): Promise<number> {
    const { store } = this.options;
    const now = this.clock.now();
    const own = new Map<string, OwnAccessKey & { state: Restriction }>();
    const shared = new Map<string, SharedAccessKey & { state: Restriction }>();
    const carried: { permissionId: Id<'permission'>; clientId: string }[] = [];
    for (const { permission, limit } of await store.limitsToCarry()) {
      const kind = this.gate.kindOf(permission.capability);
      if (!kind) continue;
      carried.push({ permissionId: permission.id, clientId: limit.clientId });
      if (!live(permission, now)) continue;
      const { holderId: userId, ownerId } = permission;
      const { clientId } = limit;
      if (ownerId !== userId) {
        if (limit.state !== 'allowed')
          restrict(shared, { userId, clientId, ownerId, kind }, limit.state);
        continue;
      }
      for (const connectionId of permission.connectionIds) {
        const key = { userId, clientId, connectionId, kind };
        if (limit.state !== 'allowed') restrict(own, key, limit.state);
        else if (limit.connectionIds && !limit.connectionIds.includes(connectionId))
          restrict(own, key, 'blocked');
      }
    }
    if (carried.length)
      await store.carryLimits(
        { own: [...own.values()], shared: [...shared.values()] },
        carried,
        now,
      );
    return carried.length;
  }

  /**
   * Carries what a person set before D263 over to tool settings, opening
   * nothing up, and returns how many it wrote:
   *
   * - an agent's Ask me or Blocked on a kind of data on an account (D187)
   *   becomes that agent's setting on each of that kind's tools there;
   * - a person who had their own agents wait for them (D150) gets Ask each
   *   time for all their agents on each read no live own permission of
   *   theirs covers on that account;
   * - a read whose own permission the person ended, with none live since,
   *   gets Ask each time for all their agents on the accounts that serve it,
   *   so asking again does not undo the end;
   * - writes need nothing: Ask each time is their built-in default.
   *
   * Where two disagree the more restrictive stands (Blocked over Ask each
   * time), and an agent's setting equal to what it would get anyway is left
   * out. A setting already there is never changed, so running it again
   * adds nothing; the server runs it once.
   */
  async carryTools(): Promise<number> {
    const { store, connections } = this.options;
    const now = this.clock.now();
    const { own, asking, ownPermissions } = await store.toolsToCarry();
    const rows = new Map<string, ToolSettingKey & { state: Restriction }>();
    const effects = new Map<string, Tool['effect']>();
    const toolsOf = new Map<
      Id<'user'>,
      Promise<{ connectionId: Id<'connection'>; kind: string; tools: Tool[] }[]>
    >();
    const accounts = (userId: Id<'user'>) => {
      if (!toolsOf.has(userId))
        toolsOf.set(
          userId,
          connections.tools(userId).then((found) =>
            found.map(({ connection, product, tools }) => {
              for (const tool of tools) effects.set(tool.id, tool.effect);
              return { connectionId: connection.id, kind: product.kind, tools };
            }),
          ),
        );
      return toolsOf.get(userId)!;
    };

    for (const row of own)
      for (const account of await accounts(row.userId))
        if (account.connectionId === row.connectionId && account.kind === row.kind)
          for (const tool of account.tools)
            restrict(
              rows,
              {
                userId: row.userId,
                clientId: row.clientId,
                connectionId: row.connectionId,
                tool: tool.id,
              },
              row.state,
            );

    const covered = new Set<string>();
    const liveFor = new Set<string>();
    const ended = new Map<Id<'user'>, Set<string>>();
    for (const p of ownPermissions) {
      if (live(p, now)) {
        liveFor.add(`${p.ownerId}|${p.capability}`);
        for (const id of p.connectionIds) covered.add(`${id}|${p.capability}`);
      } else if (p.status === 'revoked' && p.endedBy === p.ownerId)
        ended.set(p.ownerId, (ended.get(p.ownerId) ?? new Set()).add(p.capability));
    }
    const waiting = new Set(asking);
    for (const userId of new Set([...asking, ...ended.keys()]))
      for (const account of await accounts(userId))
        for (const tool of account.tools) {
          if (tool.effect !== 'read' || covered.has(`${account.connectionId}|${tool.capability}`))
            continue;
          if (
            waiting.has(userId) ||
            (ended.get(userId)?.has(tool.capability) &&
              !liveFor.has(`${userId}|${tool.capability}`))
          )
            restrict(
              rows,
              { userId, clientId: null, connectionId: account.connectionId, tool: tool.id },
              'ask',
            );
        }

    const all = [...rows.values()];
    const carried = all.filter((row) => {
      if (row.clientId === null) return true;
      const forAll = rows.get(JSON.stringify(keyOf(row, null)));
      const effect = effects.get(row.tool);
      // Read against the default of the time, as the settings were made (D289).
      const otherwise = forAll?.state ?? (effect ? before(effect) : 'allowed');
      return row.state !== otherwise;
    });
    await store.carryTools(carried, now);
    return carried.length;
  }

  /**
   * Keeps every read on the accounts these people have Allowed for all their
   * agents where nothing is set (D289), so the built-in Ask each time applies
   * only to accounts connected from now on; returns how many reads it found.
   * A setting already there is never changed, and the server runs it once.
   */
  async keepReads(userIds: readonly Id<'user'>[]): Promise<number> {
    const { store, connections } = this.options;
    const rows: (ToolSettingKey & { state: AssistantState })[] = [];
    for (const userId of userIds)
      for (const { connection, tools } of await connections.tools(userId))
        for (const tool of tools)
          if (tool.effect === 'read')
            rows.push({
              userId,
              clientId: null,
              connectionId: connection.id,
              tool: tool.id,
              state: 'allowed',
            });
    await store.carryTools(rows, this.clock.now());
    return rows.length;
  }
}

/** A tool setting's key, for `restrict`'s map, with this agent (null for all). */
function keyOf(row: ToolSettingKey, clientId: string | null): ToolSettingKey {
  return { userId: row.userId, clientId, connectionId: row.connectionId, tool: row.tool };
}

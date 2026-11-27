/**
 * Each of a person's agents on their data (D187): on their own data per kind
 * of data on each account, on what someone else shares with them per that
 * person and kind of data; and carrying over what was set on each
 * permission before. The settings apply on every path through the gate
 * (`./gate.ts`).
 */
import type {
  AssistantState,
  Id,
  OwnAccessKey,
  Permission,
  SharedAccessKey,
} from '@embassys/storage';
import type { Gate, Limit } from './gate.ts';
import { ownLimit, sharedLimit } from './gate.ts';
import type { Clock } from './shared.ts';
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
  private readonly options: Pick<PermissionsOptions, 'store'>;
  private readonly gate: Gate;
  private readonly clock: Clock;

  constructor(options: Pick<PermissionsOptions, 'store'>, gate: Gate, clock: Clock) {
    this.options = options;
    this.gate = gate;
    this.clock = clock;
  }

  /**
   * Each of these of the holder's assistants' limit on one permission they
   * hold, from their settings; an assistant missing from the map is Allowed.
   */
  async limitsOn(permission: Permission, clientIds: string[]): Promise<Map<string, Limit>> {
    const { store } = this.options;
    const found = new Map<string, Limit>();
    const kind = this.gate.kindOf(permission.capability);
    if (!kind) return found;
    if (permission.ownerId === permission.holderId) {
      const settings = await store.ownAccess(permission.holderId);
      for (const clientId of clientIds) {
        const limit = ownLimit(
          permission,
          kind,
          settings.filter((s) => s.clientId === clientId),
        );
        if (limit) found.set(clientId, limit);
      }
    } else {
      const settings = await store.sharedAccess(permission.holderId);
      for (const clientId of clientIds) {
        const limit = sharedLimit(
          permission,
          kind,
          settings.filter((s) => s.clientId === clientId),
        );
        if (limit) found.set(clientId, limit);
      }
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
}

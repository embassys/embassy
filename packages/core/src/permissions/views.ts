/**
 * Requests and permissions as either side lists them: with the people on
 * both sides, how one stands for an assistant, and whether one still waits
 * for a decision.
 */
import type { Permission, Id } from '@embassys/storage';
import type { Gate } from './gate.ts';
import { statusOf } from './policy/terms.ts';
import type { Clock } from './shared.ts';
import type { Person, PermissionView, PermissionsOptions } from './types.ts';

type Needs = Pick<
  PermissionsOptions,
  'store' | 'actions' | 'executions' | 'people' | 'connections'
>;

export class Views {
  private readonly options: Needs;
  private readonly gate: Gate;
  private readonly clock: Clock;

  constructor(options: Needs, gate: Gate, clock: Clock) {
    this.options = options;
    this.gate = gate;
    this.clock = clock;
  }

  /** A person on this server by their ID, or null. */
  person(id: Id<'user'>): Promise<Person | null> {
    return this.options.people.get(id);
  }

  /** One request or permission the person is a party to. */
  async get(userId: Id<'user'>, id: Id<'permission'>): Promise<PermissionView | null> {
    const permission = await this.options.store.get(id);
    if (!permission || (permission.ownerId !== userId && permission.holderId !== userId))
      return null;
    return this.view(permission, new Map());
  }

  /**
   * How a permission stands for one of its holder's assistants, as the
   * client API's access listing gives it: `state`, the holder's setting for it (Allowed on
   * some accounts reads as `allowed`; the app's own is always `allowed`), and
   * `usable` (the client API's `usable_by_this_agent`): the caller holds it, it is
   * live, the assistant is not blocked or disconnected, and an account it may
   * use is connected.
   */
  async forAssistant(
    permission: Permission,
    caller: { userId: Id<'user'>; clientId: string | null },
  ): Promise<{ usable: boolean; state: 'allowed' | 'ask' | 'blocked' }> {
    const now = this.clock.now();
    const limit =
      caller.clientId === null
        ? undefined
        : (await this.gate.limits([permission], caller.clientId)).get(permission.id);
    const state = limit?.state ?? 'allowed';
    const live =
      permission.holderId === caller.userId &&
      permission.status === 'approved' &&
      !(permission.validUntil && permission.validUntil <= now) &&
      !(permission.once && permission.uses > 0);
    if (!live || state === 'blocked') return { usable: false, state };
    if (caller.clientId !== null) {
      const gate = await this.gate.assistantOn(permission, {
        userId: caller.userId,
        clientId: caller.clientId,
      });
      if ('refused' in gate) return { usable: false, state };
    }
    const allowed = await this.gate.accountsFor(permission, limit, undefined);
    const connected = await this.options.connections.serving(
      permission.ownerId,
      permission.capability,
    );
    return {
      usable: !!allowed && connected.some((c) => allowed.accounts.includes(c.id)),
      state,
    };
  }

  /**
   * Whether a request or a held read or write of the person's still waits for
   * a decision: what a call that offered them the page to decide it waits on.
   */
  async undecided(
    userId: Id<'user'>,
    id: Id<'permission' | 'action' | 'execution'>,
  ): Promise<boolean> {
    const { store, actions, executions } = this.options;
    const now = this.clock.now();
    const party = (row: { ownerId: Id<'user'>; holderId: Id<'user'> }) =>
      row.ownerId === userId || row.holderId === userId;
    const request = await store.get(id as Id<'permission'>);
    if (request) return party(request) && statusOf(request, now) === 'pending';
    const action = await actions.get(id as Id<'action'>);
    if (action)
      return party(action) && action.status === 'pending_review' && action.reviewExpiresAt > now;
    const read = executions ? await executions.get(id as Id<'execution'>) : null;
    return !!read && party(read) && read.review === 'pending' && read.expiresAt > now;
  }

  /** What the person gave and what they hold, newest first. */
  async list(userId: Id<'user'>): Promise<{ given: PermissionView[]; received: PermissionView[] }> {
    const { store } = this.options;
    const [given, received] = await Promise.all([
      store.list({ ownerId: userId }),
      store.list({ holderId: userId }),
    ]);
    const known = new Map<Id<'user'>, Promise<Person | null>>();
    return {
      given: await Promise.all(given.map((p) => this.view(p, known))),
      received: await Promise.all(received.map((p) => this.view(p, known))),
    };
  }

  private async view(
    permission: Permission,
    known: Map<Id<'user'>, Promise<Person | null>>,
  ): Promise<PermissionView> {
    const person = (id: Id<'user'>) => {
      if (!known.has(id)) known.set(id, this.options.people.get(id));
      return known.get(id)!;
    };
    return {
      permission,
      status: statusOf(permission, this.clock.now()),
      owner: await person(permission.ownerId),
      holder: await person(permission.holderId),
    };
  }
}

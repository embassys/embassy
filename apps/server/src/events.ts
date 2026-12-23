/**
 * What changed, as news for the phones and assistants (D96). Decisions about
 * permissions come from the core's event stream, the same events the audit
 * trail records (`AccessEvent` in `@embassys/core`, D108): `newsSink` turns
 * each into news of the same name. Everything else comes from the stores as
 * they change: `watchStorage` wraps the stores whose changes make news and
 * emits one typed event for each, so every path that holds, passes on or
 * reconnects is seen without the core knowing who listens, including the
 * writes an `atomic` call runs together. Push notifications (`Notifier`) and
 * MCP events (`McpEvents`) subscribe.
 *
 * Events are handled after the response, in the order they happened, one at
 * a time: `DomainEvents` runs each subscriber in turn on the chain the
 * notifier keeps, so a slow or failing one is logged and never fails the
 * change it reports.
 */
import type { AccessEvent, AuditSink } from '@embassys/core';
import { storageOf, type DeviceAsk, type Id, type Storage, type Write } from '@embassys/storage';

/** The events about a permission that make news, named as the core's (`AccessEvent`). */
export type PermissionNews = Extract<
  AccessEvent['type'],
  | 'permission.requested'
  | 'permission.approved'
  | 'permission.denied'
  | 'permission.withdrawn'
  | 'permission.revoked'
  | 'permission.extended'
>;

export type DomainEvent =
  /**
   * A request waits for its owner, or was approved, denied or withdrawn, or a
   * permission was revoked or replaced by a longer one.
   */
  | { type: PermissionNews; permissionId: Id<'permission'> }
  /** A read or write was held for a check, passed on, run or decided. */
  | { type: 'execution.changed'; executionId: Id<'execution' | 'action'> }
  /** Holds lapsed or ended together, without naming each. */
  | { type: 'reviews.changed' }
  /** An account was saved, lost its sign-in, changed or went. */
  | { type: 'connection.changed'; connectionId: Id<'connection'> }
  /** The owner's phone was asked something. */
  | { type: 'deviceAsk.added'; ask: DeviceAsk }
  /** A phone's ask was answered or withdrawn. */
  | { type: 'deviceAsk.settled'; askId: Id<'deviceAsk'> }
  /** A question to someone's agents was asked, decided, sent or answered (D259). */
  | { type: 'question.changed'; questionId: Id<'question'> };

export type Emit = (event: DomainEvent) => void;

/** Whether an event is news about a permission. */
export function isPermissionNews(
  event: DomainEvent,
): event is Extract<DomainEvent, { type: PermissionNews }> {
  return event.type.startsWith('permission.');
}

/**
 * The id a held call may wait on that `event` decides (D135): a request
 * answered, withdrawn or revoked, a held read or write that changed, a
 * phone's ask that was answered or withdrawn, or a question decided or
 * answered (D259). Null for the rest.
 */
export function decidedId(event: DomainEvent): string | null {
  switch (event.type) {
    case 'permission.approved':
    case 'permission.denied':
    case 'permission.withdrawn':
    case 'permission.revoked':
      return event.permissionId;
    case 'execution.changed':
      return event.executionId;
    case 'deviceAsk.settled':
      return event.askId;
    case 'question.changed':
      return event.questionId;
    default:
      return null;
  }
}

/**
 * The core's events about permissions as news (D108): the same decision the
 * audit trail records, under the same name. A permission the server ended
 * because its last account was removed makes no news, as before.
 */
export function newsSink(emit: Emit): AuditSink {
  return {
    record: async (event) => {
      switch (event.type) {
        case 'permission.revoked':
        case 'permission.requested':
        case 'permission.approved':
        case 'permission.denied':
        case 'permission.withdrawn':
        case 'permission.extended':
          if (event.type === 'permission.revoked' && event.actor === null) return;
          emit({ type: event.type, permissionId: event.permission.id });
      }
    },
  };
}
export type DomainEventHandler = (event: DomainEvent) => Promise<void>;

/** The subscribers to what changed, run in turn after the response. */
export class DomainEvents {
  private readonly handlers: DomainEventHandler[] = [];
  private readonly later: (task: () => Promise<void>) => void;

  /** `later` runs work after the response, in order (the notifier's chain). */
  constructor(later: (task: () => Promise<void>) => void) {
    this.later = later;
  }

  /** Hears of every event from now on, after the subscribers before it. */
  on(handler: DomainEventHandler): void {
    this.handlers.push(handler);
  }

  readonly emit: Emit = (event) => {
    this.later(async () => {
      for (const handler of this.handlers) await handler(event);
    });
  };
}

/**
 * The stores, emitting an event for each change that makes news. Every other
 * store is passed through as it is.
 */
export function watchStorage(storage: Storage, emit: Emit): Storage {
  const { system } = storage;
  const { actions, executions, connections, deviceAsks } = system;
  const changed = <T extends { id: Id<'execution' | 'action'> } | null>(row: T) => {
    if (row) emit({ type: 'execution.changed', executionId: row.id });
    return row;
  };
  const account = (connectionId: Id<'connection'>) =>
    emit({ type: 'connection.changed', connectionId });
  // One person's view is built over the watched stores, so what it changes is heard too.
  return storageOf({
    ...storage,
    // The writes run together, heard once they all stand, as each is on its own.
    atomic: async (build) => {
      let built: readonly Write<unknown>[] = [];
      const done = await storage.atomic((tx) => {
        const writes = build(tx);
        built = writes;
        return writes;
      });
      if (done && built.some((write) => write.name === 'actions.settle'))
        emit({ type: 'reviews.changed' });
      return done;
    },
    system: {
      ...system,
      actions: {
        ...actions,
        hold: async (input, now) => {
          const result = await actions.hold(input, now);
          changed(result.action);
          return result;
        },
        start: async (...args) => changed(await actions.start(...args)),
        claim: async (...args) => changed(await actions.claim(...args)),
        pass: async (...args) => changed(await actions.pass(...args)),
        finish: async (...args) => changed(await actions.finish(...args)),
        reject: async (...args) => changed(await actions.reject(...args)),
        settle: async (...args) => {
          await actions.settle(...args);
          emit({ type: 'reviews.changed' });
        },
      },
      executions: {
        ...executions,
        create: async (input, at) => {
          const result = await executions.create(input, at);
          if (result.execution.review === 'pending') changed(result.execution);
          return result;
        },
        decide: async (...args) => changed(await executions.decide(...args)),
        expireHeld: async (...args) => {
          await executions.expireHeld(...args);
          emit({ type: 'reviews.changed' });
        },
      },
      connections: {
        ...connections,
        save: async (input) => {
          const saved = await connections.save(input);
          account(saved.id);
          return saved;
        },
        setStatus: async (id, status) => {
          await connections.setStatus(id, status);
          account(id);
        },
        remove: async (ownerId, id) => {
          const removed = await connections.remove(ownerId, id);
          if (removed) account(id);
          return removed;
        },
        updateProduct: async (key, change, now) => {
          const product = await connections.updateProduct(key, change, now);
          account(key.connectionId);
          return product;
        },
        removeProduct: async (key) => {
          const product = await connections.removeProduct(key);
          account(key.connectionId);
          return product;
        },
      },
      deviceAsks: {
        ...deviceAsks,
        add: async (ask, now) => {
          const added = await deviceAsks.add(ask, now);
          emit({ type: 'deviceAsk.added', ask: added });
          return added;
        },
        answer: async (key, answer, now) => {
          const answered = await deviceAsks.answer(key, answer, now);
          if (answered) emit({ type: 'deviceAsk.settled', askId: key.id });
          return answered;
        },
        withdraw: async (id) => {
          const withdrawn = await deviceAsks.withdraw(id);
          if (withdrawn) emit({ type: 'deviceAsk.settled', askId: id });
          return withdrawn;
        },
      },
    },
  });
}

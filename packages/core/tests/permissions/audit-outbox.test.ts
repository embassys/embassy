/** A write's records when the storage fails at each of its boundaries (D245). */
import { idOf, RUNNING_LAPSE_MS } from '@embassys/storage';
import type { AccessLogStore, ActionStore, AuditStore, Permission } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import type { AccessEvents, CallRequest, Permissions } from '../../src/index.ts';
import {
  call,
  connect,
  makePermissions,
  now,
  permissions,
  posted,
  setNow,
  storage,
  usePermissions,
} from './harness.ts';

const down = () => Promise.reject(new Error('the audit store went away'));

/** The access log and the audit trail of the test storage, failing while `failing()` says so. */
function stores(failing: (action?: string) => boolean) {
  const accessLog: AccessLogStore = {
    ...storage.system.accessLog,
    record: (entry) => (failing() ? down() : storage.system.accessLog.record(entry)),
  };
  const audit: AuditStore = {
    record: (event) => (failing(event.action) ? down() : storage.system.audit.record(event)),
    list: (filter) => storage.system.audit.list(filter),
  };
  return { accessLog, audit };
}

/** Every operation of the action store, bound to it, to replace one. */
function bound(actions: ActionStore): ActionStore {
  return {
    hold: actions.hold.bind(actions),
    get: actions.get.bind(actions),
    input: actions.input.bind(actions),
    latest: actions.latest.bind(actions),
    list: actions.list.bind(actions),
    start: actions.start.bind(actions),
    claim: actions.claim.bind(actions),
    pass: actions.pass.bind(actions),
    finish: actions.finish.bind(actions),
    reject: actions.reject.bind(actions),
    settle: actions.settle.bind(actions),
    lapse: actions.lapse.bind(actions),
    unresolved: actions.unresolved.bind(actions),
    resolve: actions.resolve.bind(actions),
  };
}

/** The event stream the permissions write through, whose outbox the job drains. */
const eventsOf = (made: Permissions) =>
  (made as unknown as { access: { events: AccessEvents } }).access.events;

/** What waits in the outbox, by audit action, or `call` for an access-log row. */
async function waiting(): Promise<string[]> {
  const kept = await storage.system.eventOutbox.due(new Date(Date.now() + 3_600_000), 50);
  return kept.map((k) => (k.row.kind === 'audit' ? k.row.event.action : 'call')).sort();
}

describe('a write when the storage fails (D245)', () => {
  const post = (text: string, overrides: Partial<CallRequest> = {}) =>
    call({ capability: 'test.post', input: { text }, ...overrides });
  const approved = async (text: string) => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(post(text))) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id);
    setNow(new Date(now.getTime() + 1000));
    return asked.request;
  };
  const trail = async (subjectId: string) =>
    (await storage.system.audit.list({ subjectId, limit: 20 })).map((e) => e.action).sort();

  test('with the audit store down, a write’s records wait in the outbox and the job writes them', async () => {
    let failing = false;
    const made = makePermissions(0, undefined, {
      ...stores(() => failing),
      outbox: storage.system.eventOutbox,
    });
    usePermissions(made);
    const request = await approved('hello');
    failing = true;
    expect(await permissions.call(post('hello', { requestId: request.id }))).toMatchObject({
      status: 'succeeded',
    });
    expect(posted).toEqual(['hello']);
    const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1)!;
    // Nothing reached the trail or the log; all of it waits.
    expect(await trail(action.id)).toEqual([]);
    expect(await waiting()).toEqual([
      'call',
      'execution.created',
      'execution.dispatched',
      'execution.succeeded',
    ]);
    // Still down: the job tries the first, keeps them all, and tries later.
    const events = eventsOf(made);
    expect(await events.drain()).toEqual({ recorded: 0, waiting: 4 });
    failing = false;
    // The one that failed waits a minute; the rest are written now, each with when it happened.
    expect(await events.drain()).toEqual({ recorded: 3, waiting: 1 });
    const [late] = await storage.system.eventOutbox.due(new Date(Date.now() + 3_600_000), 50);
    await storage.system.eventOutbox.defer(late!.id, new Date(0));
    expect(await events.drain()).toEqual({ recorded: 1, waiting: 0 });
    expect(await trail(action.id)).toEqual([
      'execution.created',
      'execution.dispatched',
      'execution.succeeded',
    ]);
    const [use] = await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 10 });
    expect(use).toMatchObject({ capability: 'test.post', outcome: 'ok' });
  });

  test('before its intent is kept: the storage fails and nothing is sent', async () => {
    const actions = storage.system.actions;
    usePermissions(
      makePermissions(
        0,
        undefined,
        {},
        {
          actions: {
            ...bound(actions),
            start: () => Promise.reject(new Error('the database went away')),
          },
        },
      ),
    );
    const request = await approved('hello');
    await expect(permissions.call(post('hello', { requestId: request.id }))).rejects.toThrow(
      'the database went away',
    );
    expect(posted).toEqual([]);
  });

  test('after its intent, before the provider: refused when nothing can record it, and found not done', async () => {
    let failing = false;
    // Only the dispatch's record fails: the write is held and started first.
    usePermissions(
      makePermissions(0, undefined, {
        ...stores((action) => failing && action === 'execution.dispatched'),
        failClosed: true,
      }),
    );
    const request = await approved('hello');
    failing = true;
    await expect(permissions.call(post('hello', { requestId: request.id }))).rejects.toMatchObject({
      reason: 'audit_unavailable',
    });
    expect(posted).toEqual([]);
    const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1)!;
    expect(action).toMatchObject({ status: 'running' });
    failing = false;
    setNow(new Date(now.getTime() + RUNNING_LAPSE_MS + 1000));
    expect(await permissions.reconcileWrites()).toEqual({ lapsed: 1, resolved: 1 });
    expect(await storage.system.actions.get(action.id)).toMatchObject({
      status: 'failed',
      error: 'not_done',
    });
    expect(posted).toEqual([]);
  });

  test('after the provider, before its outcome: the outbox keeps the use, the job resolves the write', async () => {
    let failing = false;
    const actions = storage.system.actions;
    usePermissions(
      makePermissions(
        0,
        undefined,
        { ...stores(() => failing), outbox: storage.system.eventOutbox },
        {
          actions: {
            ...bound(actions),
            finish: async (...args) => {
              if (failing) throw new Error('the database went away');
              return actions.finish(...args);
            },
          },
        },
      ),
    );
    const request = await approved('hello');
    failing = true;
    await expect(permissions.call(post('hello', { requestId: request.id }))).rejects.toThrow(
      'the database went away',
    );
    expect(posted).toEqual(['hello']);
    failing = false;
    setNow(new Date(now.getTime() + RUNNING_LAPSE_MS + 1000));
    expect(await permissions.reconcileWrites()).toEqual({ lapsed: 1, resolved: 1 });
    const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1)!;
    expect(action).toMatchObject({ status: 'succeeded' });
    expect(posted).toEqual(['hello']);
    // The provider's use, and what the storage did not take then, wait to be written.
    expect(await waiting()).toEqual(['call', 'execution.created', 'execution.dispatched']);
  });
});

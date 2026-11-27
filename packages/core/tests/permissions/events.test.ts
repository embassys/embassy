/** One stream of access events: what the storage writes, what further sinks hear, and failing closed. */
import type { Permission, Storage } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import type { AccessEvent } from '../../src/index.ts';
import {
  call,
  connect,
  heard,
  makePermissions,
  permissions,
  storage,
  usePermissions,
} from './harness.ts';

const searchBob = { capability: 'test.search', input: { query: 'bob' } };

async function asked(): Promise<Permission> {
  await connect('owner', 'acct-1');
  return ((await permissions.call(call(searchBob))) as { request: Permission }).request;
}

const types = () => heard.map((event) => event.type);
const trail = async (subjectId: string) =>
  (await storage.system.audit.list({ subjectId, limit: 10 })).map((event) => [
    event.action,
    event.actorType,
    event.actorId,
  ]);

describe('access events', () => {
  test('a request, its approval and its use are heard, and the storage writes each row', async () => {
    const request = await asked();
    const grant = await permissions.approve(idOf('user', 'owner'), request.id);
    await permissions.call(call(searchBob));
    expect(types()).toEqual(['permission.requested', 'permission.approved', 'call.ran']);
    expect(heard[1]).toMatchObject({
      permission: {
        id: request.id,
        ownerId: idOf('user', 'owner'),
        holderId: idOf('user', 'asker'),
      },
      actor: 'owner',
      extends: null,
    });
    expect(heard[2]).toMatchObject({
      call: { permissionId: grant.id, requesterId: idOf('user', 'asker'), actor: 'claude' },
    });
    expect(await trail(request.id)).toEqual([
      ['permission.approved', 'user', 'owner'],
      ['permission.requested', 'user', 'asker'],
    ]);
    const [approved] = await storage.system.audit.list({ subjectId: request.id, limit: 1 });
    expect(approved?.after).toMatchObject({
      status: 'approved',
      owner_user_id: 'owner',
      requester_user_id: 'asker',
      capability: 'test.search',
      connector_ids: grant.connectionIds,
    });
    // The access log's row, as it always was.
    expect(await storage.system.accessLog.list(idOf('user', 'owner'), { limit: 1 })).toMatchObject([
      { permissionId: grant.id, outcome: 'ok' },
    ]);
  });

  test('declining, withdrawing, revoking and replacing with a longer one are each recorded', async () => {
    const declined = await asked();
    await permissions.deny(idOf('user', 'owner'), declined.id, 'not now');
    const withdrawn = (
      (await permissions.call(call({ capability: 'test.search', input: { query: 'ann' } }))) as {
        request: Permission;
      }
    ).request;
    await permissions.withdraw(idOf('user', 'asker'), withdrawn.id);
    const again = (
      (await permissions.call(call({ capability: 'test.search', input: { query: 'cy' } }))) as {
        request: Permission;
      }
    ).request;
    const grant = await permissions.approve(idOf('user', 'owner'), again.id);
    const longer = await permissions.extend(
      idOf('user', 'asker'),
      grant.id,
      new Date('2026-12-31T00:00:00Z'),
    );
    await permissions.approve(idOf('user', 'owner'), longer.id);
    await permissions.revoke(idOf('user', 'asker'), longer.id, 'done with it');
    expect(types().filter((t) => t !== 'permission.requested')).toEqual([
      'permission.denied',
      'permission.withdrawn',
      'permission.approved',
      'permission.approved',
      'permission.extended',
      'permission.revoked',
    ]);
    expect(await trail(declined.id)).toContainEqual(['permission.denied', 'user', 'owner']);
    expect(await trail(withdrawn.id)).toContainEqual(['permission.withdrawn', 'user', 'asker']);
    expect(await trail(grant.id)).toContainEqual(['permission.extended', 'user', 'owner']);
    expect(await trail(longer.id)).toContainEqual(['permission.revoked', 'user', 'asker']);
    const [ended] = await storage.system.audit.list({ subjectId: grant.id, limit: 1 });
    expect(ended?.after).toMatchObject({ revoke_reason: 'extended', replaced_by: longer.id });
    const [revoked] = await storage.system.audit.list({ subjectId: longer.id, limit: 1 });
    expect(revoked?.after).toMatchObject({ status: 'revoked', revoke_reason: 'done with it' });
  });

  test('a change whose event cannot be written stands, and the failure is logged', async () => {
    const logged: string[] = [];
    const failingTrail = withFailingAudit(storage);
    usePermissions(
      makePermissions(0, undefined, {
        atomic: failingTrail,
        log: { error: (event) => void logged.push(event) },
      }),
    );
    const request = await asked();
    await expect(permissions.approve(idOf('user', 'owner'), request.id)).resolves.toMatchObject({
      status: 'approved',
    });
    expect(logged).toContain('audit.not_recorded');
    expect(await trail(request.id)).not.toContainEqual(['permission.approved', 'user', 'owner']);
  });

  test('failing closed, a change whose event cannot be written is not made', async () => {
    usePermissions(
      makePermissions(0, undefined, {
        atomic: withFailingAudit(storage),
        failClosed: true,
        log: { error: () => {} },
      }),
    );
    const request = await asked();
    await expect(permissions.approve(idOf('user', 'owner'), request.id)).rejects.toThrow(
      'audit refused',
    );
    expect(await storage.system.permissions.get(request.id)).toMatchObject({ status: 'pending' });
  });

  test('failing closed, a call whose access-log row cannot be written is refused', async () => {
    const refusing = {
      ...storage.system.accessLog,
      record: () => Promise.reject(new Error('down')),
    };
    const logged: string[] = [];
    const grantFirst = async () => {
      const request = await asked();
      await permissions.approve(idOf('user', 'owner'), request.id);
    };
    usePermissions(
      makePermissions(0, undefined, {
        accessLog: refusing,
        log: { error: (event) => void logged.push(event) },
      }),
    );
    await grantFirst();
    // Off by default: the call answers and the failure is logged.
    await expect(permissions.call(call(searchBob))).resolves.toMatchObject({
      status: 'succeeded',
    });
    expect(logged).toContain('audit.not_recorded');
    usePermissions(
      makePermissions(0, undefined, {
        accessLog: refusing,
        failClosed: true,
        log: { error: () => {} },
      }),
    );
    await expect(permissions.call(call(searchBob))).rejects.toMatchObject({
      reason: 'audit_unavailable',
    });
  });

  test('a further sink that fails is logged and never fails the call', async () => {
    const logged: string[] = [];
    const told: AccessEvent['type'][] = [];
    usePermissions(
      makePermissions(0, undefined, {
        sinks: [
          { record: () => Promise.reject(new Error('sink down')) },
          { record: async (event) => void told.push(event.type) },
        ],
        log: { error: (event) => void logged.push(event) },
      }),
    );
    const request = await asked();
    await permissions.approve(idOf('user', 'owner'), request.id);
    expect(logged).toEqual(['audit.sink_failed', 'audit.sink_failed']);
    // The sinks after it still hear each event.
    expect(told).toEqual(['permission.requested', 'permission.approved']);
  });
});

/** The storage, whose audit trail refuses every event written with a change. */
function withFailingAudit(of: Storage): Pick<Storage, 'atomic'> {
  return {
    atomic: (build) =>
      of.atomic((tx) => {
        const writes = build(tx);
        if (writes.some((write) => write.name === 'audit.record')) throw new Error('audit refused');
        return writes;
      }),
  };
}

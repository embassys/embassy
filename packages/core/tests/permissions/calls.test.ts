/** Calls on someone else's data and your own: asking, approving, following and revoking. */
import { setAgentOn } from '../grants.ts';
import type { Permission } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { MAX_PENDING, OWN_APPROVAL_NOTE, type RunResult } from '../../src/index.ts';
import {
  PEOPLE,
  storage,
  permissions,
  now,
  notified,
  makePermissions,
  connect,
  range,
  call,
  setNow,
  usePermissions,
  whileWaiting,
} from './harness.ts';

describe('calls', () => {
  test('your own data runs at once, by email or username', async () => {
    await connect('owner', 'acct-1');
    const own = await permissions.call(
      call({ caller: { userId: idOf('user', 'owner'), clientId: 'c' } }),
    );
    expect(own).toMatchObject({
      status: 'succeeded',
      permission: { holderId: idOf('user', 'owner') },
    });
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log[0]).toMatchObject({ requesterId: idOf('user', 'owner'), outcome: 'ok' });
    const byEmail = await permissions.call(
      call({
        caller: { userId: idOf('user', 'owner'), clientId: 'c' },
        target: 'owner@example.com',
      }),
    );
    expect(byEmail).toMatchObject({ status: 'succeeded' });
  });

  test('with your own assistants set to wait, your own data waits for you like anyone else', async () => {
    await connect('owner', 'acct-1');
    PEOPLE[0]!.requireOwnAgentApproval = true;
    const mine = { caller: { userId: idOf('user', 'owner'), clientId: 'c' } };
    const first = await permissions.call(call(mine));
    expect(first).toMatchObject({ status: 'waiting', created: true });
    const request = (first as { request: Permission }).request;
    expect(request).toMatchObject({ holderId: idOf('user', 'owner'), status: 'pending' });
    // Asking again joins it rather than approving it.
    expect(await permissions.call(call(mine))).toMatchObject({
      status: 'waiting',
      request: { id: request.id },
    });
    const approved = await permissions.approve(idOf('user', 'owner'), request.id);
    expect(approved.decisionNote).not.toBe(OWN_APPROVAL_NOTE);
    expect(await permissions.call(call(mine))).toMatchObject({ status: 'succeeded' });
    // A write waits too.
    expect(
      await permissions.call(
        call({ ...mine, capability: 'test.send', input: { to: 'bob@example.com', body: 'hi' } }),
      ),
    ).toMatchObject({ status: 'waiting' });
    // Turned off, the next own request is approved at once again.
    PEOPLE[0]!.requireOwnAgentApproval = false;
    expect(
      await permissions.call(call({ ...mine, capability: 'test.search', input: { query: 'x' } })),
    ).toMatchObject({ status: 'succeeded' });
  });

  test('asks the owner, tells them once, and a second ask joins the request', async () => {
    await connect('owner', 'acct-1');
    const first = await permissions.call(call({ purpose: '  Plan the trip ' }));
    expect(first).toMatchObject({ status: 'waiting', created: true });
    const request = (first as { request: Permission }).request;
    expect(request).toMatchObject({
      ownerId: idOf('user', 'owner'),
      holderId: idOf('user', 'asker'),
      purpose: 'Plan the trip',
      requestedBy: 'claude',
      terms: { scope: range },
      requestExpiresAt: new Date('2026-10-24T12:00:00Z'),
    });
    const second = await permissions.call(
      call({ caller: { userId: idOf('user', 'asker'), clientId: 'chatgpt' } }),
    );
    expect(second).toMatchObject({
      status: 'waiting',
      created: false,
      request: { id: request.id },
    });
    expect(notified.map((n) => n.id)).toEqual([request.id]);
  });

  test('an answer during the wait runs the call in the same turn', async () => {
    await connect('owner', 'acct-1');
    usePermissions(makePermissions(60_000));
    whileWaiting(async () => {
      const [waiting] = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
      if (waiting?.status === 'pending')
        await permissions.approve(idOf('user', 'owner'), waiting.id);
    });
    const outcome = await permissions.call(call());
    expect(outcome).toMatchObject({ status: 'succeeded', permission: { uses: 1 } });
    expect(now.getTime() - new Date('2026-10-17T12:00:00Z').getTime()).toBe(1000);
  });

  test('a denial during the wait is reported; with no answer the call returns waiting', async () => {
    await connect('owner', 'acct-1');
    usePermissions(makePermissions(5_000));
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting', created: true });
    expect(now.getTime() - new Date('2026-10-17T12:00:00Z').getTime()).toBe(5000);
    whileWaiting(async () => {
      for (const p of await storage.system.permissions.list({ ownerId: idOf('user', 'owner') }))
        if (p.status === 'pending') await permissions.deny(idOf('user', 'owner'), p.id);
    });
    const other = call({ input: { from: '2026-11-01T00:00:00Z' } });
    expect(await permissions.call(other)).toMatchObject({ status: 'declined' });
  });

  test('a held call checks after 1, 2 and 4 seconds, then every 5, until its wait ends', async () => {
    await connect('owner', 'acct-1');
    usePermissions(makePermissions(20_000));
    const start = now.getTime();
    const checks: number[] = [];
    whileWaiting(async () => void checks.push(now.getTime() - start));
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting', created: true });
    expect(checks).toEqual([1000, 3000, 7000, 12000, 17000, 20000]);
  });

  test('a hold the limiter refuses answers waiting at once', async () => {
    await connect('owner', 'acct-1');
    const asked: unknown[] = [];
    usePermissions(
      makePermissions(
        60_000,
        undefined,
        {},
        {
          mayHold: async (caller) => {
            asked.push(caller);
            return false;
          },
        },
      ),
    );
    const start = now.getTime();
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting', created: true });
    expect(now.getTime()).toBe(start);
    expect(asked).toEqual([{ userId: idOf('user', 'asker'), clientId: 'claude' }]);
  });

  test("the deployment's decisions wake a held call, which reads the database again", async () => {
    await connect('owner', 'acct-1');
    const waits: [string, number][] = [];
    usePermissions(
      makePermissions(
        60_000,
        undefined,
        {},
        {
          decisions: {
            waitFor: async (id, { pollMs }) => {
              waits.push([id, pollMs]);
              // Woken without a decision first: the call checks and waits again.
              if (waits.length < 2) return;
              await permissions.approve(idOf('user', 'owner'), idOf('permission', id));
            },
          },
        },
      ),
    );
    const outcome = await permissions.call(call());
    expect(outcome).toMatchObject({ status: 'succeeded' });
    const id = (outcome as { permission: Permission }).permission.id;
    expect(waits).toEqual([
      [id, 1000],
      [id, 2000],
    ]);
  });

  test('approval chooses accounts; reads leave the others out and naming one is refused', async () => {
    const one = await connect('owner', 'acct-1');
    await connect('owner', 'acct-2');
    const asked = (await permissions.call(call())) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id, { connectionIds: [one.id] });
    const read = await permissions.call(call());
    expect(read).toMatchObject({ status: 'succeeded' });
    const result = (read as { result: { accounts: { id: string }[] } }).result;
    expect(result.accounts.map((a) => a.id)).toEqual([one.id]);
    await expect(
      permissions.call(call({ account: 'acct-2@provider.example' })),
    ).rejects.toMatchObject({ reason: 'account_not_granted' });
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log[0]).toMatchObject({
      requesterId: idOf('user', 'asker'),
      outcome: 'account_not_granted',
    });
    expect(log[1]).toMatchObject({
      requesterId: idOf('user', 'asker'),
      permissionId: asked.request.id,
      outcome: 'ok',
    });
  });

  test('once: one read and its further pages; the next read asks again', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(
      call({ capability: 'test.search', input: { query: 'bob' } }),
    )) as {
      request: Permission;
    };
    const approved = await permissions.approve(idOf('user', 'owner'), asked.request.id, {
      expiry: { mode: 'once' },
    });
    expect(approved).toMatchObject({ once: true, validUntil: new Date('2026-10-24T12:00:00Z') });
    const search = { capability: 'test.search', input: { query: 'bob' } };
    const first = await permissions.call(call(search));
    expect(first).toMatchObject({ status: 'succeeded' });
    const cursor = ((first as { result: RunResult }).result.output as { next: string }).next;
    expect(
      await permissions.call(call({ ...search, input: { query: 'bob', cursor } })),
    ).toMatchObject({ status: 'succeeded' });
    expect(await permissions.call(call(search))).toMatchObject({
      status: 'waiting',
      created: true,
    });
    expect(await permissions.call(call({ ...search, requestId: asked.request.id }))).toMatchObject({
      status: 'permission_inactive',
    });
  });

  test('an approved search covers a narrower one without asking again; a wider one asks (D248)', async () => {
    await connect('owner', 'acct-1');
    const searching = (query: string) =>
      permissions.call(call({ capability: 'test.search', input: { query } }));
    const asked = (await searching('rep')) as { request: Permission };
    const grant = await permissions.approve(idOf('user', 'owner'), asked.request.id);
    for (const query of ['report', 'rep AND march', 'report OR repair']) {
      const ran = await searching(query);
      expect(ran).toMatchObject({ status: 'succeeded', permission: { id: grant.id } });
      // It runs the narrower search, not the approved one.
      expect((ran as { result: RunResult }).result.output).toMatchObject({
        items: [{ id: `acct-1:${query}` }],
      });
    }
    for (const query of ['prep', 'rep OR march', 're']) {
      expect(await searching(query)).toMatchObject({ status: 'waiting', created: true });
    }
    // Only the first ask reached the owner; each wider one is a request of its own.
    expect(notified.map((n) => n.id)[0]).toBe(asked.request.id);
    expect(notified).toHaveLength(4);
  });

  test('how long: what the asker asked for, else 30 days; until a date; forever', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(
      call({ expiresAt: new Date('2026-10-20T00:00:00Z') }),
    )) as {
      request: Permission;
    };
    expect(await permissions.approve(idOf('user', 'owner'), asked.request.id)).toMatchObject({
      validUntil: new Date('2026-10-20T00:00:00Z'),
    });
    const later = (await permissions.call(call({ input: { from: '2026-12-01T00:00:00Z' } }))) as {
      request: Permission;
    };
    expect(await permissions.approve(idOf('user', 'owner'), later.request.id)).toMatchObject({
      validUntil: new Date('2026-11-16T12:00:00Z'),
    });
    const third = (await permissions.call(
      call({ capability: 'test.search', input: { query: 'x' } }),
    )) as {
      request: Permission;
    };
    await expect(
      permissions.approve(idOf('user', 'owner'), third.request.id, {
        expiry: { mode: 'until', until: new Date('2026-10-01T00:00:00Z') },
      }),
    ).rejects.toMatchObject({ reason: 'invalid_decision' });
    expect(
      await permissions.approve(idOf('user', 'owner'), third.request.id, {
        expiry: { mode: 'forever' },
      }),
    ).toMatchObject({ validUntil: null });
    setNow(new Date('2026-10-21T00:00:00Z'));
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting' });
  });

  test("an end must be in the future, and the owner's days never pass 30", async () => {
    await connect('owner', 'acct-1');
    await expect(
      permissions.call(call({ expiresAt: new Date('2026-10-17T11:00:00Z') })),
    ).rejects.toMatchObject({ reason: 'expires_at_invalid' });
    const ask = async (query: string) =>
      (
        (await permissions.call(call({ capability: 'test.search', input: { query } }))) as {
          request: Permission;
        }
      ).request.id;
    expect(
      await permissions.approve(idOf('user', 'owner'), await ask('a'), { validityDays: 2 }),
    ).toMatchObject({
      validUntil: new Date('2026-10-19T12:00:00Z'),
    });
    expect(
      await permissions.approve(idOf('user', 'owner'), await ask('b'), { validityDays: 90 }),
    ).toMatchObject({
      validUntil: new Date('2026-11-16T12:00:00Z'),
    });
  });

  test('a location names one device; your own is approved at once with a note', async () => {
    await connect('owner', 'acct-1');
    const own = await permissions.call(
      call({
        caller: { userId: idOf('user', 'owner'), clientId: 'c' },
        capability: 'test.where',
        input: {},
      }),
    );
    expect(own).toMatchObject({ status: 'succeeded' });
    const [mine] = (
      await storage.system.permissions.list({ holderId: idOf('user', 'owner') })
    ).filter((p) => p.capability === 'test.where');
    expect(mine).toMatchObject({ status: 'approved', decisionNote: OWN_APPROVAL_NOTE });
    const two = await connect('owner', 'acct-2');
    const asked = (await permissions.call(call({ capability: 'test.where', input: {} }))) as {
      request: Permission;
    };
    for (const decision of [{}, { connectionIds: [mine!.connectionIds[0]!, two.id] }])
      await expect(
        permissions.approve(idOf('user', 'owner'), asked.request.id, decision),
      ).rejects.toMatchObject({
        reason: 'one_location_device',
      });
    expect(
      await permissions.approve(idOf('user', 'owner'), asked.request.id, {
        connectionIds: [two.id],
      }),
    ).toMatchObject({ status: 'approved', connectionIds: [two.id] });
  });

  test('with several location devices, your own waits for you to choose one', async () => {
    await connect('owner', 'acct-1');
    await connect('owner', 'acct-2');
    expect(
      await permissions.call(
        call({
          caller: { userId: idOf('user', 'owner'), clientId: 'c' },
          capability: 'test.where',
          input: {},
        }),
      ),
    ).toMatchObject({ status: 'waiting' });
  });

  test('only the owner decides, with an account connected and not twice', async () => {
    const asked = (await permissions.call(call())) as { request: Permission };
    await expect(
      permissions.approve(idOf('user', 'asker'), asked.request.id),
    ).rejects.toMatchObject({
      reason: 'not_found',
    });
    await expect(
      permissions.approve(idOf('user', 'owner'), asked.request.id),
    ).rejects.toMatchObject({
      reason: 'invalid_decision',
    });
    const one = await connect('owner', 'acct-1');
    await expect(
      permissions.approve(idOf('user', 'owner'), asked.request.id, {
        connectionIds: [idOf('connection', 'someone-else')],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_decision' });
    await permissions.approve(idOf('user', 'owner'), asked.request.id, { connectionIds: [one.id] });
    await expect(permissions.deny(idOf('user', 'owner'), asked.request.id)).rejects.toMatchObject({
      reason: 'not_found',
    });
  });

  test('revoking stops the next call; either side can; again answers the same; a request is not a grant', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id);
    expect(await permissions.call(call())).toMatchObject({ status: 'succeeded' });
    await permissions.revoke(idOf('user', 'owner'), asked.request.id);
    expect(await permissions.call(call())).toMatchObject({ status: 'waiting', created: true });
    const waiting = (
      await storage.system.permissions.list({ holderId: idOf('user', 'asker') })
    ).find((p) => p.status === 'pending');
    expect(
      await permissions.revoke(idOf('user', 'asker'), asked.request.id, 'again'),
    ).toMatchObject({
      status: 'revoked',
      endedBy: idOf('user', 'owner'),
      revokeReason: null,
    });
    await expect(permissions.revoke(idOf('user', 'asker'), waiting!.id)).rejects.toMatchObject({
      reason: 'grant_not_found',
    });
    expect(await storage.system.permissions.get(waiting!.id)).toMatchObject({ status: 'pending' });
  });

  test('a request_id is followed, never asked again, and only by its holder', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    const follow = call({ requestId: asked.request.id });
    expect(await permissions.call(follow)).toMatchObject({ status: 'waiting', created: false });
    await expect(
      permissions.call({
        ...follow,
        caller: { userId: idOf('user', 'owner'), clientId: 'c' },
        target: 'riley',
      }),
    ).rejects.toMatchObject({ reason: 'not_found' });
    await expect(
      permissions.call({ ...follow, capability: 'test.search', input: { query: 'x' } }),
    ).rejects.toMatchObject({ reason: 'request_mismatch' });
    setNow(new Date('2026-10-25T00:00:00Z'));
    expect(await permissions.call(follow)).toMatchObject({ status: 'expired' });
    expect(notified).toHaveLength(1);
  });

  test('unknown people and too many waiting requests are refused', async () => {
    await expect(permissions.call(call({ target: 'nobody' }))).rejects.toMatchObject({
      reason: 'target_not_found',
    });
    for (let i = 0; i < MAX_PENDING; i++)
      await permissions.call(call({ capability: 'test.search', input: { query: `q${i}` } }));
    await expect(
      permissions.call(call({ capability: 'test.search', input: { query: 'one more' } })),
    ).rejects.toMatchObject({ reason: 'too_many_pending_requests' });
  });

  test('lists what each side gave and holds', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    const owner = await permissions.list(idOf('user', 'owner'));
    expect(owner.received).toEqual([]);
    expect(owner.given).toMatchObject([
      { status: 'pending', holder: { username: 'riley' }, owner: { username: 'olive' } },
    ]);
    setNow(new Date('2026-10-25T00:00:00Z'));
    expect((await permissions.list(idOf('user', 'asker'))).received).toMatchObject([
      { status: 'expired' },
    ]);
    expect(await permissions.get(idOf('user', 'owner'), asked.request.id)).not.toBeNull();
    expect(await permissions.get(idOf('user', 'nobody'), asked.request.id)).toBeNull();
  });
  test('an agent set on a person and kind of data is set on every permission of it, now and later (D187)', async () => {
    await connect('owner', 'acct-1');
    const asked = async (from: string) =>
      (
        (await permissions.call(call({ input: { from, to: '2026-10-30T00:00:00Z' } }))) as {
          request: Permission;
        }
      ).request;
    const wide = await asked('2026-10-18T00:00:00Z');
    const narrow = await asked('2026-10-19T00:00:00Z');
    await permissions.approve(idOf('user', 'owner'), wide.id);
    await permissions.approve(idOf('user', 'owner'), narrow.id, { expiry: { mode: 'forever' } });
    await setAgentOn(storage, wide.id, 'claude', 'blocked', 'calendar', now);
    const read = call({ input: { from: '2026-10-20T00:00:00Z', to: '2026-10-21T00:00:00Z' } });
    expect(await permissions.call(read)).toMatchObject({ status: 'assistant_blocked' });
    expect(
      await permissions.forAssistant(narrow, { userId: idOf('user', 'asker'), clientId: 'claude' }),
    ).toEqual({ usable: false, state: 'blocked' });
    // Asking anew does not put it to Olive again.
    expect(
      await permissions.call(
        call({ input: { from: '2026-10-17T00:00:00Z', to: '2026-10-30T00:00:00Z' } }),
      ),
    ).toMatchObject({ status: 'assistant_blocked' });
    // One given later, asked by another of the holder's agents, is blocked too for this one.
    const later = (
      (await permissions.call(
        call({
          caller: { userId: idOf('user', 'asker'), clientId: 'chatgpt' },
          input: { from: '2026-10-17T00:00:00Z', to: '2026-10-30T00:00:00Z' },
        }),
      )) as { request: Permission }
    ).request;
    await permissions.approve(idOf('user', 'owner'), later.id);
    expect(
      await permissions.forAssistant((await storage.system.permissions.get(later.id))!, {
        userId: idOf('user', 'asker'),
        clientId: 'claude',
      }),
    ).toEqual({ usable: false, state: 'blocked' });
    expect(
      await permissions.call({
        ...read,
        caller: { userId: idOf('user', 'asker'), clientId: 'chatgpt' },
      }),
    ).toMatchObject({ status: 'succeeded' });
    // A setting stored on one permission itself no longer applies.
    await setAgentOn(storage, wide.id, 'claude', 'allowed', 'calendar', now);
    await storage.system.permissions.setAssistant(narrow.id, 'claude', 'blocked', null, now);
    expect(await permissions.call(read)).toMatchObject({ status: 'succeeded' });
  });
  test("a permission that covers none of the owner's accounts is not taken for a blocked agent", async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(call())) as { request: Permission };
    const grant = await permissions.approve(idOf('user', 'owner'), asked.request.id);
    // As one moved from another server before its owner connected the account again.
    await storage.system.permissions.setConnections(grant.id, idOf('user', 'owner'), [], now);
    const outcome = await permissions.call(call());
    expect(outcome).not.toMatchObject({ status: 'assistant_blocked' });
    // The owner is asked again, as when nothing covers the call.
    expect(outcome).toMatchObject({ status: 'waiting', created: true });
    expect((outcome as { request: Permission }).request.id).not.toBe(grant.id);
    expect(notified.map((n) => n.id)).toContain((outcome as { request: Permission }).request.id);
    // A write, too.
    const write = call({ capability: 'test.send', input: { to: 'bob@example.com', body: 'hi' } });
    const sent = (await permissions.call(write)) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), sent.request.id);
    await storage.system.permissions.setConnections(
      sent.request.id,
      idOf('user', 'owner'),
      [],
      now,
    );
    const again = await permissions.call({
      ...write,
      input: { to: 'bob@example.com', body: 'hello' },
    });
    expect(again).not.toMatchObject({ status: 'assistant_blocked' });
    expect((again as { request: Permission }).request.id).not.toBe(sent.request.id);
  });
});

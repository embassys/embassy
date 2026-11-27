/** Writes held for the owner to confirm, and the first write the owner read on the request page. */
import { setAgentOn } from '../grants.ts';
import { idOf, RUNNING_LAPSE_MS } from '@embassys/storage';
import type { Action, Permission } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { type CallOutcome, type CallRequest } from '../../src/index.ts';
import {
  heard,
  sent,
  posted,
  storage,
  permissions,
  now,
  notified,
  makePermissions,
  connect,
  call,
  setNow,
  usePermissions,
  whileWaiting,
  setConnected,
} from './harness.ts';

describe('writes', () => {
  const write = (body: string, to = 'bob@example.com', overrides: Partial<CallRequest> = {}) =>
    call({ capability: 'test.send', input: { to, body }, ...overrides });
  const approved = async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(write('first'))) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id);
    return asked.request;
  };

  test('the first write is held with the request and sent once on approval', async () => {
    await connect('owner', 'acct-1');
    const first = await permissions.call(write('hello'));
    expect(first).toMatchObject({ status: 'waiting', created: true });
    const request = (first as { request: Permission }).request;
    expect(await permissions.call(write('hello'))).toMatchObject({
      status: 'waiting',
      created: false,
      request: { id: request.id },
    });
    expect(notified).toHaveLength(1);
    expect(sent).toEqual([]);
    const [held] = await permissions.writes(idOf('user', 'owner'), request.id);
    expect(held).toMatchObject({
      status: 'pending_review',
      input: { to: 'bob@example.com', body: 'hello' },
    });
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);
    // The first write is the request's to approve, not a review yet.
    await expect(permissions.review(idOf('user', 'owner'), held!.action.id)).rejects.toMatchObject({
      reason: 'not_found',
    });

    expect(await permissions.approve(idOf('user', 'owner'), request.id)).toMatchObject({ uses: 1 });
    expect(sent).toEqual(['bob@example.com:hello']);
    const again = await permissions.call(write('hello'));
    expect(again).toMatchObject({
      status: 'succeeded',
      action: { status: 'succeeded' },
      result: { output: { sent: 'bob@example.com' } },
    });
    expect(
      await permissions.call(write('hello', undefined, { requestId: request.id })),
    ).toMatchObject({ status: 'succeeded' });
    expect(sent).toHaveLength(1);
    const [done] = await permissions.writes(idOf('user', 'asker'), request.id);
    expect(done).toMatchObject({ status: 'succeeded', input: null });
  });

  test('each later write waits for the owner to confirm it', async () => {
    const request = await approved();
    const second = await permissions.call(write('second'));
    expect(second).toMatchObject({ status: 'pending_review', created: true });
    const action = (second as { action: { id: string } }).action;
    expect(await permissions.call(write('second'))).toMatchObject({
      status: 'pending_review',
      created: false,
      action: { id: action.id },
    });
    expect((await permissions.reviews(idOf('user', 'owner'))).map((a) => a.id)).toEqual([
      action.id,
    ]);
    await expect(
      permissions.confirm(idOf('user', 'asker'), idOf('action', action.id)),
    ).rejects.toMatchObject({
      reason: 'not_found',
    });
    expect(
      await permissions.review(idOf('user', 'owner'), idOf('action', action.id)),
    ).toMatchObject({
      input: { to: 'bob@example.com', body: 'second' },
      permission: { id: request.id },
    });
    expect(
      await permissions.confirm(idOf('user', 'owner'), idOf('action', action.id)),
    ).toMatchObject({
      status: 'succeeded',
    });
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', action.id)),
    ).rejects.toMatchObject({
      reason: 'review_already_decided',
    });
    expect(await permissions.call(write('second'))).toMatchObject({ status: 'succeeded' });
    expect(sent).toEqual(['bob@example.com:first', 'bob@example.com:second']);

    const third = (await permissions.call(write('third'))) as { action: { id: string } };
    expect(
      await permissions.refuse(idOf('user', 'owner'), idOf('action', third.action.id)),
    ).toMatchObject({
      status: 'rejected',
    });
    expect(
      await permissions.call(write('third', undefined, { requestId: request.id })),
    ).toMatchObject({ status: 'rejected' });
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);
    expect(sent).toHaveLength(2);

    // Another recipient is not covered: it asks again.
    expect(await permissions.call(write('hi', 'eve@example.com'))).toMatchObject({
      status: 'waiting',
      created: true,
    });
    expect(
      await permissions.call(write('hi', 'eve@example.com', { requestId: request.id })),
    ).toMatchObject({ status: 'permission_inactive' });
  });

  test("a later write waits as long as the server lets it, never past its permission's end", async () => {
    await approved();
    const minutes = (outcome: CallOutcome) =>
      ((outcome as { action: Action }).action.reviewExpiresAt.getTime() - now.getTime()) / 60_000;
    // 24 hours until the admin chooses otherwise.
    expect(minutes(await permissions.call(write('day')))).toBe(24 * 60);
    usePermissions(makePermissions(0, 10));
    expect(minutes(await permissions.call(write('soon')))).toBe(10);
    usePermissions(makePermissions(0, 7 * 24 * 60));
    const short = (await permissions.call(write('x', 'sam@example.com'))) as {
      request: Permission;
    };
    await permissions.approve(idOf('user', 'owner'), short.request.id, {
      expiry: { mode: 'until', until: new Date(now.getTime() + 30 * 60_000) },
    });
    expect(minutes(await permissions.call(write('y', 'sam@example.com')))).toBe(30);
    // Once it lapses, confirming it is refused and nothing is sent.
    const held = (await permissions.call(write('late'))) as { action: Action };
    setNow(new Date(held.action.reviewExpiresAt.getTime() + 1));
    await expect(permissions.confirm(idOf('user', 'owner'), held.action.id)).rejects.toMatchObject({
      reason: 'review_expired',
    });
  });

  test('Ask me: the holder confirms a write first, then the owner', async () => {
    const request = await approved();
    await setAgentOn(storage, request.id, 'claude', 'ask', 'calendar', now);
    const held = await permissions.call(write('checked'));
    expect(held).toMatchObject({
      status: 'pending_review',
      action: { holderCheck: true },
      request: { id: request.id },
    });
    const id = (held as { action: { id: string } }).action.id;
    // Only the holder sees it, and the owner cannot run it yet.
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);
    expect((await permissions.reviews(idOf('user', 'asker'))).map((a) => a.id)).toEqual([id]);
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', id)),
    ).rejects.toMatchObject({
      reason: 'not_found',
    });
    expect(await permissions.confirm(idOf('user', 'asker'), idOf('action', id))).toMatchObject({
      status: 'pending_review',
      holderCheck: false,
    });
    expect(sent).toEqual(['bob@example.com:first']);
    expect(await permissions.reviews(idOf('user', 'asker'))).toEqual([]);
    expect((await permissions.reviews(idOf('user', 'owner'))).map((a) => a.id)).toEqual([id]);
    expect(await permissions.confirm(idOf('user', 'owner'), idOf('action', id))).toMatchObject({
      status: 'succeeded',
    });
    expect(sent).toEqual(['bob@example.com:first', 'bob@example.com:checked']);

    // The holder's no ends it; the owner is never asked.
    const refused = (await permissions.call(write('no'))) as { action: { id: string } };
    expect(
      await permissions.refuse(idOf('user', 'asker'), idOf('action', refused.action.id)),
    ).toMatchObject({
      status: 'rejected',
    });
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);

    // Blocked: refused without holding it.
    await setAgentOn(storage, request.id, 'claude', 'blocked', 'calendar', now);
    expect(await permissions.call(write('blocked'))).toMatchObject({
      status: 'assistant_blocked',
      request: { id: request.id },
    });
    expect(
      await permissions.call(write('blocked', undefined, { requestId: request.id })),
    ).toMatchObject({ status: 'assistant_blocked' });
    expect(
      (await permissions.writes(idOf('user', 'asker'), request.id)).filter(
        (w) => w.status === 'pending_review',
      ),
    ).toEqual([]);
  });

  test('each step of a write is in the audit trail with the client API names', async () => {
    const request = await approved();
    const events = async (id: string) =>
      (await storage.system.audit.list({ subjectType: 'execution', subjectId: id, limit: 10 }))
        .reverse()
        .map((e) => [e.action, e.actorId, (e.after as { status: string }).status]);
    const [first] = await permissions.writes(idOf('user', 'owner'), request.id);
    // The first write runs on approving the request, which is no review of it.
    expect(await events(first!.action.id)).toEqual([
      ['execution.created', 'asker', 'pending_review'],
      ['execution.dispatched', 'asker', 'running'],
      ['execution.succeeded', 'asker', 'succeeded'],
    ]);
    const second = (await permissions.call(write('second'))) as { action: { id: string } };
    await permissions.confirm(idOf('user', 'owner'), idOf('action', second.action.id));
    expect(await events(second.action.id)).toEqual([
      ['execution.created', 'asker', 'pending_review'],
      ['execution.approved', 'owner', 'running'],
      ['execution.dispatched', 'asker', 'running'],
      ['execution.succeeded', 'asker', 'succeeded'],
    ]);
    const [approvedEvent] = await storage.system.audit.list({
      subjectId: second.action.id,
      action: 'execution.approved',
      limit: 1,
    });
    expect(approvedEvent).toMatchObject({
      actorType: 'user',
      subjectType: 'execution',
      after: {
        owner_user_id: 'owner',
        permission_id: request.id,
        connector_ids: [expect.any(String)],
      },
    });
    const third = (await permissions.call(write('third'))) as { action: { id: string } };
    await permissions.refuse(idOf('user', 'owner'), idOf('action', third.action.id));
    expect(await events(third.action.id)).toEqual([
      ['execution.created', 'asker', 'pending_review'],
      ['execution.rejected', 'owner', 'rejected'],
    ]);
    await setAgentOn(storage, request.id, 'claude', 'ask', 'calendar', now);
    const checked = (await permissions.call(write('checked'))) as { action: { id: string } };
    await permissions.confirm(idOf('user', 'asker'), idOf('action', checked.action.id));
    expect(await events(checked.action.id)).toEqual([
      ['execution.created', 'asker', 'pending_review'],
      ['execution.confirmed', 'asker', 'pending_review'],
    ]);
  });

  test('a held write does not run once its assistant is blocked or disconnected', async () => {
    const request = await approved();
    const held = (await permissions.call(write('later'))) as { action: { id: string } };
    await setAgentOn(storage, request.id, 'claude', 'blocked', 'calendar', now);
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', held.action.id)),
    ).rejects.toMatchObject({
      reason: 'assistant_blocked',
    });
    await setAgentOn(storage, request.id, 'claude', 'allowed', 'calendar', now);
    setConnected(false);
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', held.action.id)),
    ).rejects.toMatchObject({
      reason: 'credential_inactive',
    });
    expect(sent).toEqual(['bob@example.com:first']);
    setConnected(true);
    expect(
      await permissions.confirm(idOf('user', 'owner'), idOf('action', held.action.id)),
    ).toMatchObject({
      status: 'succeeded',
    });
    expect(sent).toEqual(['bob@example.com:first', 'bob@example.com:later']);
  });

  test('a confirmation during the wait returns the result in the same turn', async () => {
    await approved();
    usePermissions(makePermissions(60_000));
    whileWaiting(async () => {
      for (const review of await permissions.reviews(idOf('user', 'owner')))
        await permissions.confirm(idOf('user', 'owner'), review.id);
    });
    expect(await permissions.call(write('now'))).toMatchObject({ status: 'succeeded' });
    expect(sent).toEqual(['bob@example.com:first', 'bob@example.com:now']);
  });

  test('declining rejects the held write; revoking or lapsing ends held ones', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(write('no'))) as { request: Permission };
    await permissions.deny(idOf('user', 'owner'), asked.request.id);
    expect(
      await permissions.call(write('no', undefined, { requestId: asked.request.id })),
    ).toMatchObject({ status: 'declined' });
    expect(await permissions.writes(idOf('user', 'owner'), asked.request.id)).toMatchObject([
      { status: 'rejected' },
    ]);

    const request = await approved();
    const held = (await permissions.call(write('later'))) as { action: { id: string } };
    await permissions.revoke(idOf('user', 'owner'), request.id);
    expect(
      await permissions.call(write('later', undefined, { requestId: request.id })),
    ).toMatchObject({ status: 'permission_inactive' });
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', held.action.id)),
    ).rejects.toMatchObject({
      reason: 'review_expired',
    });

    const other = await permissions.call(write('slow', 'sam@example.com'));
    const pending = (other as { request: Permission }).request;
    setNow(new Date('2026-10-25T00:00:00Z'));
    expect(
      await permissions.call(write('slow', 'sam@example.com', { requestId: pending.id })),
    ).toMatchObject({ status: 'expired' });
    expect(sent).toEqual(['bob@example.com:first']);
  });
});

describe('writes the owner read on the request page', () => {
  const post = (text: string, overrides: Partial<CallRequest> = {}) =>
    call({ capability: 'test.post', input: { text }, ...overrides });
  const send = (body: string, overrides: Partial<CallRequest> = {}) =>
    call({ capability: 'test.send', input: { to: 'bob@example.com', body }, ...overrides });

  test("an exact write runs on the assistant's next call, without asking again, and only once", async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(post('hi'))) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id);
    // Approving does not run it, and the owner is not asked to confirm it again.
    expect(posted).toEqual([]);
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);
    expect(await permissions.call(post('hi', { requestId: asked.request.id }))).toMatchObject({
      status: 'succeeded',
    });
    expect(posted).toEqual(['hi']);
    // The same write again is that write; it never runs twice.
    expect(await permissions.call(post('hi'))).toMatchObject({ status: 'succeeded' });
    expect(posted).toEqual(['hi']);

    // One that failed has spent its permission.
    const failing = (await permissions.call(post('fail'))) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), failing.request.id);
    setNow(new Date(now.getTime() + 1000));
    expect(await permissions.call(post('fail'))).toMatchObject({ status: 'failed' });
    await expect(
      permissions.call(post('fail', { requestId: failing.request.id })),
    ).resolves.toMatchObject({ status: 'failed' });
    expect(await storage.system.permissions.get(failing.request.id)).toMatchObject({ uses: 1 });
  });

  test('the owner can run an exact write as they approve it, on one account', async () => {
    await connect('owner', 'acct-1');
    const two = await connect('owner', 'acct-2');
    const asked = (await permissions.call(post('now'))) as { request: Permission };
    await expect(
      permissions.approve(idOf('user', 'owner'), asked.request.id, { executeNow: true }),
    ).rejects.toMatchObject({ reason: 'immediate_action_one_account' });
    await permissions.approve(idOf('user', 'owner'), asked.request.id, {
      executeNow: true,
      connectionIds: [two.id],
    });
    expect(posted).toEqual(['now']);
    expect(await permissions.call(post('now'))).toMatchObject({ status: 'succeeded' });
    expect(posted).toEqual(['now']);
    // A write each of which the owner confirms does not run on approval over several accounts.
    const message = (await permissions.call(send('x'))) as { request: Permission };
    await expect(
      permissions.approve(idOf('user', 'owner'), message.request.id, { executeNow: true }),
    ).rejects.toMatchObject({ reason: 'immediate_action_not_approved' });
    const read = (await permissions.call(call())) as { request: Permission };
    await expect(
      permissions.approve(idOf('user', 'owner'), read.request.id, { executeNow: true }),
    ).rejects.toMatchObject({ reason: 'immediate_action_not_approved' });
  });

  test('an exact write the owner chose to confirm waits for them on the next call', async () => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(post('check'))) as { request: Permission };
    await expect(
      permissions.approve(idOf('user', 'owner'), asked.request.id, {
        confirmWrite: true,
        executeNow: true,
      }),
    ).rejects.toMatchObject({ reason: 'immediate_action_not_approved' });
    await permissions.approve(idOf('user', 'owner'), asked.request.id, { confirmWrite: true });
    expect(await storage.system.permissions.get(asked.request.id)).toMatchObject({
      terms: { before_mutation: true },
    });
    expect(await permissions.call(post('check'))).toMatchObject({ status: 'pending_review' });
    expect(posted).toEqual([]);
    expect(await permissions.reviews(idOf('user', 'owner'))).toHaveLength(1);
  });

  test('an approval during the wait runs the exact write in the same turn', async () => {
    await connect('owner', 'acct-1');
    usePermissions(makePermissions(60_000));
    whileWaiting(async () => {
      for (const request of notified.splice(0))
        await permissions.approve(idOf('user', 'owner'), request.id);
    });
    expect(await permissions.call(post('soon'))).toMatchObject({ status: 'succeeded' });
    expect(posted).toEqual(['soon']);
  });

  test('a first write over several accounts runs once the assistant names one, not asked again', async () => {
    await connect('owner', 'acct-1');
    await connect('owner', 'acct-2');
    const asked = (await permissions.call(send('hello'))) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), asked.request.id);
    expect(sent).toEqual([]);
    expect(await permissions.reviews(idOf('user', 'owner'))).toEqual([]);
    expect(
      await permissions.call(
        send('hello', { requestId: asked.request.id, account: 'acct-2@provider.example' }),
      ),
    ).toMatchObject({ status: 'succeeded' });
    expect(sent).toEqual(['bob@example.com:hello']);
    // Every later one waits for the owner, as before.
    expect(
      await permissions.call(send('again', { account: 'acct-2@provider.example' })),
    ).toMatchObject({ status: 'pending_review' });
    expect(sent).toHaveLength(1);
  });

  describe('a write whose outcome is not known (D244)', () => {
    const post = (text: string, overrides: Partial<CallRequest> = {}) =>
      call({ capability: 'test.post', input: { text }, ...overrides });
    /** Asks for an exact write, approves it, and runs it as the assistant's next call does. */
    const approve = async (text: string) => {
      await connect('owner', 'acct-1');
      const asked = (await permissions.call(post(text))) as { request: Permission };
      await permissions.approve(idOf('user', 'owner'), asked.request.id);
      setNow(new Date(now.getTime() + 1000));
      return {
        request: asked.request,
        run: () => permissions.call(post(text, { requestId: asked.request.id })),
      };
    };
    const lapse = () => setNow(new Date(now.getTime() + RUNNING_LAPSE_MS + 1000));

    test('a provider that acted but never answered is unknown, never failed, and never sent again', async () => {
      const { request, run } = await approve('no answer');
      expect(await run()).toMatchObject({ status: 'unknown' });
      expect(posted).toEqual(['no answer']);
      const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1);
      expect(action).toMatchObject({ status: 'unknown', error: 'temporarily_unavailable' });
      // Asking again is that write: it tells the assistant, and sends nothing.
      expect(await permissions.call(post('no answer'))).toMatchObject({
        status: 'unknown',
        action: { id: action!.id },
      });
      expect(posted).toEqual(['no answer']);
      expect(heard.map((e) => e.type)).toContain('write.unknown');
      // The job asks the provider by the operation ID: it has the post.
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 0, resolved: 1 });
      expect(await permissions.call(post('no answer'))).toMatchObject({
        status: 'succeeded',
        result: { output: { posted: 'no answer' } },
      });
      expect(posted).toEqual(['no answer']);
    });

    test('your own assistant on your own accounts: the same, sent once', async () => {
      await connect('owner', 'acct-1');
      const mine = (text: string) =>
        call({
          capability: 'test.post',
          input: { text },
          caller: { userId: idOf('user', 'owner'), clientId: 'c' },
        });
      // Approved at once and run at once, as a held write with its operation ID.
      expect(await permissions.call(mine('no answer'))).toMatchObject({ status: 'unknown' });
      expect(posted).toEqual(['no answer']);
      // The assistant trying again is that write: nothing is sent again.
      expect(await permissions.call(mine('no answer'))).toMatchObject({ status: 'unknown' });
      expect(posted).toEqual(['no answer']);
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 0, resolved: 1 });
      expect(await permissions.call(mine('no answer'))).toMatchObject({ status: 'succeeded' });
      expect(posted).toEqual(['no answer']);
    });

    test('a worker that dies after the provider acted leaves it running; the job finds it done', async () => {
      // The database is lost between the provider's answer and keeping it.
      let lost = true;
      const actions = storage.system.actions;
      usePermissions(
        makePermissions(
          0,
          undefined,
          {},
          {
            actions: {
              hold: actions.hold.bind(actions),
              get: actions.get.bind(actions),
              input: actions.input.bind(actions),
              latest: actions.latest.bind(actions),
              list: actions.list.bind(actions),
              start: actions.start.bind(actions),
              pass: actions.pass.bind(actions),
              reject: actions.reject.bind(actions),
              settle: actions.settle.bind(actions),
              lapse: actions.lapse.bind(actions),
              unresolved: actions.unresolved.bind(actions),
              resolve: actions.resolve.bind(actions),
              finish: async (...args) => {
                if (lost) throw new Error('the database went away');
                return actions.finish(...args);
              },
            },
          },
        ),
      );
      const { request, run } = await approve('hello');
      await expect(run()).rejects.toThrow('the database went away');
      lost = false;
      expect(posted).toEqual(['hello']);
      const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1);
      expect(action).toMatchObject({ status: 'running' });
      expect(await permissions.call(post('hello'))).toMatchObject({ status: 'running' });
      // Not yet: it may still be running somewhere.
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 0, resolved: 0 });
      lapse();
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 1, resolved: 1 });
      expect(await permissions.call(post('hello'))).toMatchObject({ status: 'succeeded' });
      expect(posted).toEqual(['hello']);
      expect(await storage.system.actions.input(action!.id)).toBeNull();
    });

    test('a worker that dies before the provider acted is found not done', async () => {
      const { request, run } = await approve('die before');
      await expect(run()).rejects.toThrow('killed');
      expect(posted).toEqual([]);
      const action = (await storage.system.actions.list({ permissionId: request.id })).at(-1);
      expect(action).toMatchObject({ status: 'unknown', error: 'error' });
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 0, resolved: 1 });
      expect(await storage.system.actions.get(action!.id)).toMatchObject({
        status: 'failed',
        error: 'not_done',
      });
      expect(posted).toEqual([]);
    });

    test('a write its provider cannot look up stays unknown, and is never sent again', async () => {
      await connect('owner', 'acct-1');
      const write = () =>
        call({ capability: 'test.send', input: { to: 'bob@example.com', body: 'no answer' } });
      const asked = (await permissions.call(write())) as { request: Permission };
      await permissions.approve(idOf('user', 'owner'), asked.request.id);
      expect(await permissions.call(write())).toMatchObject({ status: 'unknown' });
      expect(await permissions.reconcileWrites()).toEqual({ lapsed: 0, resolved: 0 });
      expect(await permissions.call(write())).toMatchObject({ status: 'unknown' });
      expect(sent).toEqual(['bob@example.com:no answer']);
    });
  });
});

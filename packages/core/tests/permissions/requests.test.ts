/** Asking for longer, and your own data as a permission you hold (own-agent access, D42). */
import { ConnectorRegistry } from '@embassys/connector-sdk';
import { idOf } from '@embassys/storage';
import type { Id, Permission } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { Access, Connections, Permissions, type CallRequest } from '../../src/index.ts';
import {
  sent,
  posted,
  fake,
  people,
  storage,
  connections,
  permissions,
  vault,
  now,
  notified,
  makePermissions,
  connect,
  call,
  usePermissions,
  clearNotified,
  harness,
  PEOPLE,
} from './harness.ts';

/** Other dates than the harness's `range`, for a call the first permission does not cover. */
const range2 = { from: '2026-10-25T00:00:00.000Z', to: '2026-10-26T00:00:00.000Z' };

describe('asking for longer', () => {
  const searchBob = { capability: 'test.search', input: { query: 'bob' } };
  const approvedSearch = async (decision = {}) => {
    await connect('owner', 'acct-1');
    const asked = (await permissions.call(call(searchBob))) as { request: Permission };
    return permissions.approve(idOf('user', 'owner'), asked.request.id, decision);
  };

  test('asks the owner again with the same terms; approving replaces the old permission', async () => {
    const grant = await approvedSearch();
    clearNotified();
    const until = new Date('2026-12-31T00:00:00Z');
    const request = await permissions.extend(idOf('user', 'asker'), grant.id, until);
    expect(request).toMatchObject({
      status: 'pending',
      ownerId: idOf('user', 'owner'),
      holderId: idOf('user', 'asker'),
      capability: 'test.search',
      terms: { inputs: { query: 'bob' }, extends: grant.id },
      purpose: grant.purpose,
      requestedBy: null,
      askedUntil: until,
    });
    expect(notified.map((n) => n.id)).toEqual([request.id]);
    expect(await permissions.extensions(idOf('user', 'asker'))).toEqual(
      new Map([[grant.id, request.id]]),
    );
    await expect(permissions.extend(idOf('user', 'asker'), grant.id, until)).rejects.toMatchObject({
      reason: 'extension_pending',
    });
    // A call for the same thing still runs under the old permission meanwhile.
    expect(await permissions.call(call(searchBob))).toMatchObject({
      status: 'succeeded',
      permission: { id: grant.id },
    });

    const longer = await permissions.approve(idOf('user', 'owner'), request.id);
    expect(longer).toMatchObject({ status: 'approved', validUntil: until });
    expect(await storage.system.permissions.get(grant.id)).toMatchObject({
      status: 'revoked',
      endedBy: idOf('user', 'owner'),
    });
    expect(await permissions.extensions(idOf('user', 'asker'))).toEqual(new Map());
    // The new permission covers the same inputs.
    expect(await permissions.call(call(searchBob))).toMatchObject({
      status: 'succeeded',
      permission: { id: request.id },
    });
  });

  test('declining leaves the old permission as it was, and the holder can ask again', async () => {
    const grant = await approvedSearch();
    const until = new Date('2026-12-31T00:00:00Z');
    const request = await permissions.extend(idOf('user', 'asker'), grant.id, until);
    await permissions.deny(idOf('user', 'owner'), request.id);
    expect(await storage.system.permissions.get(grant.id)).toMatchObject({ status: 'approved' });
    expect(await permissions.extend(idOf('user', 'asker'), grant.id, until)).toMatchObject({
      status: 'pending',
    });
  });

  test("only the holder of someone else's live read with an end, not one-time", async () => {
    const grant = await approvedSearch();
    const until = new Date('2026-12-31T00:00:00Z');
    await expect(permissions.extend(idOf('user', 'owner'), grant.id, until)).rejects.toMatchObject({
      reason: 'not_found',
    });
    await permissions.revoke(idOf('user', 'owner'), grant.id);
    await expect(permissions.extend(idOf('user', 'asker'), grant.id, until)).rejects.toMatchObject({
      reason: 'grant_not_extendable',
    });
    for (const expiry of [{ mode: 'once' }, { mode: 'forever' }] as const) {
      const asked = (await permissions.call(
        call({ capability: 'test.search', input: { query: expiry.mode } }),
      )) as { request: Permission };
      await permissions.approve(idOf('user', 'owner'), asked.request.id, { expiry });
      await expect(
        permissions.extend(idOf('user', 'asker'), asked.request.id, until),
      ).rejects.toMatchObject({
        reason: 'grant_not_extendable',
      });
    }
    // A write's request carries its first message, which approving would send again.
    const write = (await permissions.call(
      call({ capability: 'test.send', input: { to: 'bob@example.com', body: 'hi' } }),
    )) as { request: Permission };
    await permissions.approve(idOf('user', 'owner'), write.request.id);
    await expect(
      permissions.extend(idOf('user', 'asker'), write.request.id, until),
    ).rejects.toMatchObject({
      reason: 'grant_not_extendable',
    });
  });
});

describe('your own data, as a permission you hold (own-agent access)', () => {
  const me = { userId: idOf('user', 'owner'), clientId: 'claude' };
  const mine = (overrides: Partial<CallRequest> = {}) => call({ caller: me, ...overrides });

  test('is approved at once over every account, and later calls use it', async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    const outcome = await permissions.call(mine());
    expect(outcome).toMatchObject({ status: 'succeeded' });
    const [own] = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
    expect(own).toMatchObject({
      holderId: idOf('user', 'owner'),
      status: 'approved',
      requestedBy: 'claude',
      validUntil: new Date('2026-11-16T12:00:00Z'),
    });
    expect(new Set(own!.connectionIds)).toEqual(new Set([first.id, second.id]));
    // Nobody is told: it was the user asking.
    expect(notified).toEqual([]);
    // Another of the user's assistants uses the same permission.
    expect(
      await permissions.call(
        mine({ caller: { userId: idOf('user', 'owner'), clientId: 'chatgpt' } }),
      ),
    ).toMatchObject({ status: 'succeeded', permission: { id: own!.id } });
    expect(await storage.system.permissions.list({ ownerId: idOf('user', 'owner') })).toHaveLength(
      1,
    );
    expect((await storage.system.accessLog.list(idOf('user', 'owner')))[0]).toMatchObject({
      permissionId: own!.id,
    });
  });

  /**
   * Sets one tool on one of the owner's accounts for one of their agents,
   * or for all of them with `clientId` null; null takes it off (D263).
   */
  const setOn = (
    connectionId: Id<'connection'>,
    state: 'allowed' | 'ask' | 'blocked' | null,
    clientId: string | null = 'claude',
    tool = 'test.window',
  ) =>
    storage.system.permissions.setToolSetting(
      { userId: idOf('user', 'owner'), clientId, connectionId, tool },
      state,
      now,
    );
  const read = (outcome: unknown) =>
    (outcome as { result: { accounts: { id: string }[] } }).result.accounts.map((a) => a.id);

  test('Blocked on an account leaves it out, names it, and a later account joins as Allowed', async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    await permissions.call(mine());
    const [own] = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
    await setOn(first.id, 'blocked');
    const limited = await permissions.call(mine());
    expect(limited).toMatchObject({
      status: 'succeeded',
      permission: { id: own!.id },
      leftOut: [{ id: first.id, label: 'acct-1@provider.example' }],
    });
    expect(read(limited)).toEqual([second.id]);
    // Naming the blocked account is refused for this assistant, not for another.
    expect(await permissions.call(mine({ account: 'acct-1@provider.example' }))).toMatchObject({
      status: 'assistant_blocked',
      own: { blocked: [{ id: first.id, label: 'acct-1@provider.example' }] },
    });
    const other = await permissions.call(
      mine({
        caller: { userId: idOf('user', 'owner'), clientId: 'chatgpt' },
        account: 'acct-1@provider.example',
      }),
    );
    expect(other).toMatchObject({ status: 'succeeded' });
    expect(other).not.toHaveProperty('leftOut');
    // Naming the other account reads it and leaves nothing unsaid.
    const named = await permissions.call(mine({ account: 'acct-2@provider.example' }));
    expect(read(named)).toEqual([second.id]);
    expect(named).not.toHaveProperty('leftOut');
    // An account connected later joins it, Allowed.
    const later = await connect('owner', 'acct-3');
    expect(await permissions.joinOwn(idOf('user', 'owner'), later.id)).toEqual([own!.id]);
    expect((await storage.system.permissions.get(own!.id))!.connectionIds).toContain(later.id);
    expect(await permissions.joinOwn(idOf('user', 'owner'), later.id)).toEqual([]);
    expect(new Set(read(await permissions.call(mine())))).toEqual(new Set([second.id, later.id]));
    // Back to the setting for all agents, it reads everything.
    await setOn(first.id, null);
    expect(read(await permissions.call(mine()))).toHaveLength(3);
  });

  test('a write over several accounts asks on the review when Ask each time, or names one first when Allowed', async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    const post = mine({ capability: 'test.post', input: { text: 'hello' } });
    // Default for writes is Ask each time: hold immediately so the person picks once on the review.
    const held = await permissions.call(post);
    expect(held).toMatchObject({ status: 'pending_review' });
    expect(posted).toEqual([]);
    const action = (held as { action: { id: string } }).action;
    const choices = await permissions.reviewChoices(
      idOf('user', 'owner'),
      idOf('action', action.id),
    );
    expect(choices).toMatchObject({
      field: null,
      noun: 'account',
      defaultIndex: null,
      options: [
        { account_id: first.id, account: 'acct-1@provider.example' },
        { account_id: second.id, account: 'acct-2@provider.example' },
      ],
    });
    // Confirming without choosing an account refuses cleanly.
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', action.id)),
    ).rejects.toMatchObject({ reason: 'account_choice_required' });
    // Confirming with the chosen account runs it there.
    expect(
      await permissions.confirm(idOf('user', 'owner'), idOf('action', action.id), {
        account: second.id,
      }),
    ).toMatchObject({ status: 'succeeded' });
    expect(posted).toEqual(['hello']);

    // When Allowed (no confirmation page), omitting account returns account_required before anything runs.
    const allowPost = (id: Id<'connection'>) =>
      storage.system.permissions.setToolSetting(
        { userId: idOf('user', 'owner'), clientId: null, connectionId: id, tool: 'test.post' },
        'allowed',
        now,
      );
    await allowPost(first.id);
    await allowPost(second.id);
    const secondPost = mine({ capability: 'test.post', input: { text: 'allowed' } });
    const refused = await permissions.call(secondPost).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      reason: 'account_required',
      accounts: [
        { account_id: first.id, account: 'acct-1@provider.example' },
        { account_id: second.id, account: 'acct-2@provider.example' },
      ],
    });
    expect(posted).toEqual(['hello']);
    // Naming one runs immediately.
    expect(
      await permissions.call({ ...secondPost, account: 'acct-2@provider.example' }),
    ).toMatchObject({
      status: 'succeeded',
    });
    expect(posted).toEqual(['hello', 'allowed']);
  });

  test('Blocked on every account refuses it, under this permission or any later one', async () => {
    const first = await connect('owner', 'acct-1');
    await permissions.call(mine());
    const [own] = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
    await setOn(first.id, 'blocked');
    const blocked = { blocked: [{ id: first.id, label: 'acct-1@provider.example' }] };
    expect(await permissions.call(mine())).toMatchObject({
      status: 'assistant_blocked',
      request: { id: own!.id },
      own: blocked,
    });
    // Asking for other dates does not make a new request.
    expect(await permissions.call(mine({ input: range2 }))).toMatchObject({
      status: 'assistant_blocked',
      request: { id: own!.id },
      own: blocked,
    });
    expect(await storage.system.permissions.list({ ownerId: idOf('user', 'owner') })).toHaveLength(
      1,
    );
    // Another tool of the same kind of data is approved at once as before, and not blocked.
    const search = await permissions.call(
      mine({ capability: 'test.search', input: { query: 'x' } }),
    );
    expect(search).toMatchObject({ status: 'succeeded' });
    expect(
      (await storage.system.permissions.list({ ownerId: idOf('user', 'owner') }))
        .map((p) => p.capability)
        .sort(),
    ).toEqual(['test.search', 'test.window']);
    expect(await permissions.forAssistant(own!, me)).toEqual({ usable: false, state: 'blocked' });
    // Settings stored on the permission itself no longer apply to your own data.
    await setOn(first.id, null);
    await storage.system.permissions.setAssistant(own!.id, 'claude', 'blocked', null, now);
    expect(await permissions.call(mine())).toMatchObject({ status: 'succeeded' });
  });

  test('waiting on you answers at once; with no connector set up, yours or anyone’s is not_connected', async () => {
    usePermissions(makePermissions(60_000));
    const started = now;
    expect(await permissions.call(mine())).toMatchObject({ status: 'waiting', created: true });
    expect(now).toEqual(started);
    expect(notified).toHaveLength(1);
    const offered = new ConnectorRegistry().offer(fake);
    usePermissions(
      new Permissions({
        store: storage.system.permissions,
        actions: storage.system.actions,
        vault,
        access: new Access({
          log: storage.system.accessLog,
          registry: offered,
          connections,
          fetch: () => Promise.reject(new Error('no network')),
        }),
        connections: new Connections({
          store: storage.system.connections,
          registry: offered,
          vault,
          publicUrl: 'https://tenant.example',
          fetch: () => Promise.reject(new Error('no network')),
        }),
        people,
      }),
    );
    await expect(
      permissions.call(mine({ capability: 'test.search', input: { query: 'x' } })),
    ).rejects.toMatchObject({ reason: 'not_connected' });
    // Nobody could approve it, so someone else's assistant hears so at once too.
    await expect(
      permissions.call(call({ capability: 'test.search', input: { query: 'x' } })),
    ).rejects.toMatchObject({ reason: 'not_connected' });
  });

  test('with no account it waits for you; after you end one, your agents ask you each time for it', async () => {
    expect(await permissions.call(mine())).toMatchObject({ status: 'waiting', created: true });
    await storage.system.permissions.withdraw(
      (await storage.system.permissions.list({ ownerId: idOf('user', 'owner') }))[0]!.id,
      idOf('user', 'owner'),
      now,
    );
    const account = await connect('owner', 'acct-1');
    await permissions.call(mine());
    const own = (await storage.system.permissions.list({ ownerId: idOf('user', 'owner') })).find(
      (p) => p.status === 'approved',
    )!;
    // Ending it, as an app made before D263 offers, sets Ask each time for all
    // your agents; the other reads stay Allowed, as you had them.
    await permissions.revoke(idOf('user', 'owner'), own.id);
    const settings = await storage.system.permissions.toolSettings(idOf('user', 'owner'));
    expect(settings.filter((s) => s.tool === 'test.window')).toEqual([
      expect.objectContaining({
        clientId: null,
        connectionId: account.id,
        tool: 'test.window',
        state: 'ask',
      }),
    ]);
    expect(
      settings.filter((s) => s.tool !== 'test.window').map((s) => [s.clientId, s.state]),
    ).toEqual([
      [null, 'allowed'],
      [null, 'allowed'],
    ]);
    // Nothing runs without you: this account cannot keep a read for you to
    // check (the kept-read tests show one held), so it is refused.
    await expect(permissions.call(mine())).rejects.toMatchObject({
      reason: 'result_unavailable',
    });
  });

  test('a write asks you each time; Allowed runs it at once, Blocked refuses it (D263)', async () => {
    const account = await connect('owner', 'acct-1');
    const send = (body: string) =>
      mine({ capability: 'test.send', input: { to: 'bob@example.com', body } });
    const held = await permissions.call(send('one'));
    expect(held).toMatchObject({ status: 'pending_review' });
    expect(sent).toEqual([]);
    const action = (held as { action: { id: string } }).action;
    expect(
      await permissions.confirm(idOf('user', 'owner'), idOf('action', action.id)),
    ).toMatchObject({ status: 'succeeded' });
    expect(sent).toEqual(['bob@example.com:one']);
    // Allowed for all your agents, it runs at once.
    await setOn(account.id, 'allowed', null, 'test.send');
    expect(await permissions.call(send('two'))).toMatchObject({ status: 'succeeded' });
    expect(sent).toEqual(['bob@example.com:one', 'bob@example.com:two']);
    // Ask each time for this agent alone, it is held again.
    await setOn(account.id, 'ask', 'claude', 'test.send');
    const again = (await permissions.call(send('later'))) as { action: { id: string } };
    expect(again).toMatchObject({ status: 'pending_review' });
    // Held, then Blocked before you confirm it: it does not run.
    await setOn(account.id, 'blocked', 'claude', 'test.send');
    await expect(
      permissions.confirm(idOf('user', 'owner'), idOf('action', again.action.id)),
    ).rejects.toMatchObject({ reason: 'own_agent_blocked' });
    // Blocked, a write on that account is refused and nothing is sent.
    expect(await permissions.call(send('four'))).toMatchObject({
      status: 'assistant_blocked',
      own: { blocked: [{ id: account.id }], tool: 'Send' },
    });
    expect(sent).toHaveLength(2);
  });

  test("carries each permission's old settings over, opening nothing up", async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    await permissions.call(mine());
    await permissions.call(mine({ capability: 'test.search', input: { query: 'x' } }));
    const own = await storage.system.permissions.list({ ownerId: idOf('user', 'owner') });
    const windowed = own.find((p) => p.capability === 'test.window')!;
    const search = own.find((p) => p.capability === 'test.search')!;
    // Claude was allowed on the first account only of one, and asked first on the other.
    await storage.system.permissions.setAssistant(
      windowed.id,
      'claude',
      'allowed',
      [first.id],
      now,
    );
    await storage.system.permissions.setAssistant(search.id, 'claude', 'ask', null, now);
    // ChatGPT was blocked on one; an ended permission's settings never count.
    await storage.system.permissions.setAssistant(search.id, 'chatgpt', 'blocked', null, now);
    const ended = await permissions.call(
      mine({ capability: 'test.post', input: { text: 'x' }, account: 'acct-1@provider.example' }),
    );
    expect(ended).toMatchObject({ status: 'pending_review' });
    const post = (await storage.system.permissions.list({ ownerId: idOf('user', 'owner') })).find(
      (p) => p.capability === 'test.post',
    )!;
    await storage.system.permissions.setAssistant(post.id, 'gemini', 'blocked', null, now);
    await permissions.revoke(idOf('user', 'owner'), post.id);
    // Someone else's: Claude asked first on one of Olive's, blocked on another of the same kind.
    await connect('owner', 'acct-9');
    const theirs = async (query: string) => {
      const asked = (await permissions.call(
        call({ capability: 'test.search', input: { query } }),
      )) as { request: Permission };
      return permissions.approve(idOf('user', 'owner'), asked.request.id);
    };
    const one = await theirs('one');
    const two = await theirs('two');
    await storage.system.permissions.setAssistant(one.id, 'claude', 'ask', null, now);
    await storage.system.permissions.setAssistant(two.id, 'claude', 'blocked', null, now);
    expect(await permissions.carryLimits()).toBe(6);
    expect(await storage.system.permissions.sharedAccess(idOf('user', 'asker'))).toEqual([
      expect.objectContaining({
        clientId: 'claude',
        ownerId: idOf('user', 'owner'),
        kind: 'calendar',
        state: 'blocked',
      }),
    ]);
    const settings = await storage.system.permissions.ownAccess(idOf('user', 'owner'));
    const by = (clientId: string, id: string) =>
      settings.find((s) => s.clientId === clientId && s.connectionId === id)?.state;
    // The second account: blocked from the first permission beats ask from the other.
    expect(by('claude', second.id)).toBe('blocked');
    expect(by('claude', first.id)).toBe('ask');
    expect(by('chatgpt', first.id)).toBe('blocked');
    expect(by('chatgpt', second.id)).toBe('blocked');
    expect(settings.filter((s) => s.clientId === 'gemini')).toEqual([]);
    expect(settings.every((s) => s.kind === 'calendar')).toBe(true);
    // Once only: a setting changed since is not undone by another start.
    await storage.system.permissions.setOwnAccess(
      {
        userId: idOf('user', 'owner'),
        clientId: 'claude',
        connectionId: second.id,
        kind: 'calendar',
      },
      'allowed',
      now,
    );
    expect(await permissions.carryLimits()).toBe(0);
    expect(by('claude', second.id)).toBe('blocked');
    expect(
      (await storage.system.permissions.ownAccess(idOf('user', 'owner'), 'claude')).find(
        (s) => s.connectionId === second.id,
      ),
    ).toBeUndefined();
  });
});

describe('carrying settings over to tools (D263)', () => {
  const owner = idOf('user', 'owner');
  const me = { userId: owner, clientId: 'claude' };
  /**
   * Takes off the settings for all agents, as a server before D289 had none
   * for reads it ran at once: the carry runs on that, before the reads are
   * kept Allowed.
   */
  const asBefore = async () => {
    for (const s of await storage.system.permissions.toolSettings(owner))
      if (s.clientId === null)
        await storage.system.permissions.setToolSetting(
          { userId: owner, clientId: null, connectionId: s.connectionId, tool: s.tool },
          null,
          now,
        );
  };

  test('per kind of data, the D150 switch and ended reads become tool settings, opening nothing up', async () => {
    const first = await connect('owner', 'acct-1');
    const second = await connect('owner', 'acct-2');
    // Claude asked first on the first account's calendar; ChatGPT was blocked on the second.
    await storage.system.permissions.setOwnAccess(
      { userId: owner, clientId: 'claude', connectionId: first.id, kind: 'calendar' },
      'ask',
      now,
    );
    await storage.system.permissions.setOwnAccess(
      { userId: owner, clientId: 'chatgpt', connectionId: second.id, kind: 'calendar' },
      'blocked',
      now,
    );
    // The owner ended their own search, and none is live since; the window read is live.
    await permissions.call(call({ caller: me }));
    await permissions.call(call({ caller: me, capability: 'test.search', input: { query: 'x' } }));
    const search = (await storage.system.permissions.list({ ownerId: owner })).find(
      (p) => p.capability === 'test.search',
    )!;
    await storage.system.permissions.revoke(search.id, owner, now, null);

    await asBefore();
    expect(await permissions.carryTools()).toBeGreaterThan(0);
    const settings = await storage.system.permissions.toolSettings(owner);
    const at = (clientId: string | null, connectionId: string, tool: string) =>
      settings.find(
        (s) => s.clientId === clientId && s.connectionId === connectionId && s.tool === tool,
      )?.state;
    // Every read of the kind on that account, for that agent; a write asks anyway.
    expect(at('claude', first.id, 'test.window')).toBe('ask');
    expect(at('claude', first.id, 'test.send')).toBeUndefined();
    expect(at('chatgpt', second.id, 'test.window')).toBe('blocked');
    expect(at('chatgpt', second.id, 'test.send')).toBe('blocked');
    // The ended search asks for all agents on every account; the live window read does not.
    expect(at(null, first.id, 'test.search')).toBe('ask');
    expect(at(null, second.id, 'test.search')).toBe('ask');
    expect(at(null, first.id, 'test.window')).toBeUndefined();
    // Claude's own Ask on the search equals what all agents get now, so it is left out.
    expect(at('claude', first.id, 'test.search')).toBeUndefined();
    // Running it again adds nothing and changes nothing the person set since.
    await storage.system.permissions.setToolSetting(
      { userId: owner, clientId: null, connectionId: second.id, tool: 'test.search' },
      'allowed',
      now,
    );
    await permissions.carryTools();
    expect(
      (await storage.system.permissions.toolSettings(owner)).find(
        (s) => s.clientId === null && s.connectionId === second.id && s.tool === 'test.search',
      )?.state,
    ).toBe('allowed');
    // Then the reads are kept Allowed (D289) where the carry set nothing.
    await permissions.keepReads([owner]);
    const kept = await storage.system.permissions.toolSettings(owner);
    const keptAt = (clientId: string | null, connectionId: string, tool: string) =>
      kept.find(
        (s) => s.clientId === clientId && s.connectionId === connectionId && s.tool === tool,
      )?.state;
    expect(keptAt(null, first.id, 'test.search')).toBe('ask');
    expect(keptAt(null, first.id, 'test.window')).toBe('allowed');
    expect(keptAt('claude', first.id, 'test.window')).toBe('ask');
    expect(keptAt('chatgpt', second.id, 'test.window')).toBe('blocked');
    expect(keptAt(null, first.id, 'test.send')).toBeUndefined();
  });

  test('a person whose own agents waited for them (D150) gets Ask each time on reads not already approved', async () => {
    await harness.deleteUser(owner);
    await harness.addUser(owner, PEOPLE[0]!.email, { requireOwnAgentApproval: true });
    const account = await connect('owner', 'acct-1');
    // As D150 had it: the owner approved their agent's window read themselves.
    const asked = (await permissions.call(call({ caller: me }))) as { request?: Permission };
    if (asked.request) await permissions.approve(owner, asked.request.id);
    await asBefore();
    await permissions.carryTools();
    const settings = await storage.system.permissions.toolSettings(owner);
    expect(settings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clientId: null,
          connectionId: account.id,
          tool: 'test.search',
          state: 'ask',
        }),
      ]),
    );
    // The window read they had approved stays Allowed.
    expect(settings.find((s) => s.tool === 'test.window')).toBeUndefined();
  });
});

describe('every tool asks until the person allows it (D289)', () => {
  const owner = idOf('user', 'owner');
  const me = { userId: owner, clientId: 'claude' };
  const set = (
    connectionId: Id<'connection'>,
    clientId: string | null,
    tool: string,
    state: 'allowed' | 'ask' | 'blocked',
  ) =>
    storage.system.permissions.setToolSetting(
      { userId: owner, clientId, connectionId, tool },
      state,
      now,
    );

  test('the reads on accounts already connected are kept Allowed, and nothing set is changed', async () => {
    const first = await connect('owner', 'acct-1', { asks: true });
    const second = await connect('owner', 'acct-2', { asks: true });
    // What the person set already: Ask each time on one read for all their
    // agents, and Claude Blocked on another.
    await set(first.id, null, 'test.search', 'ask');
    await set(second.id, 'claude', 'test.window', 'blocked');
    await permissions.keepReads([owner, idOf('user', 'asker')]);
    const settings = await storage.system.permissions.toolSettings(owner);
    const at = (clientId: string | null, connectionId: string, tool: string) =>
      settings.find(
        (s) => s.clientId === clientId && s.connectionId === connectionId && s.tool === tool,
      )?.state;
    for (const account of [first, second]) {
      expect(at(null, account.id, 'test.window')).toBe('allowed');
      expect(at(null, account.id, 'test.where')).toBe('allowed');
      // Writes stay on the built-in Ask each time.
      expect(at(null, account.id, 'test.send')).toBeUndefined();
      expect(at(null, account.id, 'test.post')).toBeUndefined();
    }
    expect(at(null, first.id, 'test.search')).toBe('ask');
    expect(at(null, second.id, 'test.search')).toBe('allowed');
    expect(at('claude', second.id, 'test.window')).toBe('blocked');
    // Someone with no accounts gets nothing.
    expect(await storage.system.permissions.toolSettings(idOf('user', 'asker'))).toEqual([]);
    // Again, it adds and changes nothing.
    await permissions.keepReads([owner]);
    expect(await storage.system.permissions.toolSettings(owner)).toEqual(settings);
    // Claude's own Blocked still applies over the kept Allowed: its read
    // covers the first account only.
    const outcome = await permissions.call(call({ caller: me }));
    expect(
      (outcome as { result: { accounts: { id: string }[] } }).result.accounts.map((a) => a.id),
    ).toEqual([first.id]);
  });
});

describe('checking an approval', () => {
  const asked = async () => {
    const account = await connect('owner', 'acct-1');
    const call1 = await permissions.call(
      call({ capability: 'test.search', input: { query: 'x' } }),
    );
    return { account, request: (call1 as { request: Permission }).request };
  };
  const refused = async (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: { reason?: string }) => error.reason,
    );

  test('refuses what approving refuses, in order, before anything is decided', async () => {
    const { account, request } = await asked();
    const id = account.id;
    const check = (choice: Parameters<typeof permissions.checkApproval>[2]) =>
      refused(permissions.checkApproval(idOf('user', 'owner'), request, choice));
    expect(await check({ connectionIds: null })).toBe('account_choice_required');
    expect(await check({ connectionIds: ['nope'] })).toBe('connector_not_found');
    expect(await check({ connectionIds: [id], narrowableParams: ['query'] })).toBe(
      'exact_inputs_required',
    );
    expect(await check({ connectionIds: [id] })).toBe('guardrail_choice_required');
    expect(await check({ connectionIds: [id], guardrails: { before_release: true } })).toBe(
      'review_not_available',
    );
    expect(
      await permissions.checkApproval(idOf('user', 'owner'), request, {
        connectionIds: [id, id],
        guardrails: { before_release: false },
      }),
    ).toEqual({ connectionIds: [id], checkEach: false, confirmWrite: false });
    expect((await permissions.get(idOf('user', 'owner'), request.id))?.permission.status).toBe(
      'pending',
    );
  });
});

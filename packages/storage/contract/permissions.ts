import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf, type Id } from '../src/index.ts';
import type {
  AccessLogFilter,
  NewPermissionRequest,
  PermissionDecision,
  Storage,
} from '../src/index.ts';
import {
  type Suite,
  type StorageHarness,
  NOW,
  account,
  OWNER,
  OTHER,
  THIRD,
  nothing,
} from './harness.ts';

/** Requests and the permissions they become. */
export function permissions(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('permissions', () => {
    const HOUR = 3_600_000;
    const ask = (overrides: Partial<NewPermissionRequest> = {}): NewPermissionRequest => ({
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'calendar.events',
      terms: { scope: { from: null, to: null } },
      termsKey: 'key-1',
      purpose: 'See your calendar',
      requestedBy: 'client-1',
      requestExpiresAt: new Date(NOW.getTime() + 24 * HOUR),
      askedUntil: null,
      ...overrides,
    });
    const decision = (overrides: Partial<PermissionDecision> = {}): PermissionDecision => ({
      once: false,
      validUntil: new Date(NOW.getTime() + 48 * HOUR),
      connectionIds: [idOf('connection', 'c-1')],
      ...overrides,
    });

    test('takes a connection off live permissions, narrowing or revoking them', async () => {
      const approved = async (
        termsKey: string,
        connectionIds: Id<'connection'>[],
        capability?: string,
      ) => {
        const { permission } = await storage.system.permissions.request(
          ask({ termsKey, ...(capability ? { capability } : {}) }),
          NOW,
        );
        return (await storage.system.permissions.approve(
          permission.id,
          OWNER,
          decision({ connectionIds }),
          NOW,
        ))!;
      };
      const both = await approved('k-both', [idOf('connection', 'c-1'), idOf('connection', 'c-2')]);
      const only = await approved('k-only', [idOf('connection', 'c-1')]);
      const elsewhere = await approved('k-else', [idOf('connection', 'c-2')]);
      const mail = await approved('k-mail', [idOf('connection', 'c-1')], 'email.search');
      const later = new Date(NOW.getTime() + 1000);

      expect(
        await storage.system.permissions.dropConnection(
          OTHER,
          idOf('connection', 'c-1'),
          ['calendar.events'],
          later,
        ),
      ).toEqual({ narrowed: [], revoked: [] });
      expect(
        await storage.system.permissions.dropConnection(
          OWNER,
          idOf('connection', 'c-1'),
          [],
          later,
        ),
      ).toEqual({
        narrowed: [],
        revoked: [],
      });
      expect(
        await storage.system.permissions.dropConnection(
          OWNER,
          idOf('connection', 'c-1'),
          ['calendar.events'],
          later,
        ),
      ).toEqual({ narrowed: [both.id], revoked: [only.id] });
      expect(await storage.system.permissions.get(both.id)).toMatchObject({
        status: 'approved',
        connectionIds: [idOf('connection', 'c-2')],
      });
      // The server ended it, not a person, with `account_removed` as its reason.
      expect(await storage.system.permissions.get(only.id)).toMatchObject({
        status: 'revoked',
        endedAt: later,
        endedBy: null,
        revokeReason: 'account_removed',
        connectionIds: [idOf('connection', 'c-1')],
      });
      expect(await storage.system.permissions.get(elsewhere.id)).toMatchObject({
        status: 'approved',
      });
      expect(await storage.system.permissions.get(mail.id)).toMatchObject({ status: 'approved' });

      expect(
        await storage.system.permissions.addConnection(
          both.id,
          OTHER,
          idOf('connection', 'c-3'),
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.permissions.addConnection(
          both.id,
          OWNER,
          idOf('connection', 'c-3'),
          later,
        ),
      ).toMatchObject({ connectionIds: [idOf('connection', 'c-2'), idOf('connection', 'c-3')] });
      // Already covered, or no longer live: nothing changes.
      expect(
        await storage.system.permissions.addConnection(
          both.id,
          OWNER,
          idOf('connection', 'c-3'),
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.permissions.addConnection(
          only.id,
          OWNER,
          idOf('connection', 'c-3'),
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.permissions.addConnection(
          nothing('permission'),
          OWNER,
          idOf('connection', 'c-3'),
          later,
        ),
      ).toBeNull();
    });

    test('sets the accounts a live permission covers, for its owner only', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(
        await storage.system.permissions.setConnections(
          permission.id,
          OWNER,
          [idOf('connection', 'c-2')],
          NOW,
        ),
      ).toBeNull();
      await storage.system.permissions.approve(
        permission.id,
        OWNER,
        decision({
          connectionIds: [idOf('connection', 'c-1')],
          validUntil: new Date(NOW.getTime() + HOUR),
        }),
        NOW,
      );
      const later = new Date(NOW.getTime() + 1000);
      expect(
        await storage.system.permissions.setConnections(
          permission.id,
          OTHER,
          [idOf('connection', 'c-2')],
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.permissions.setConnections(
          permission.id,
          OWNER,
          [idOf('connection', 'c-2'), idOf('connection', 'c-3'), idOf('connection', 'c-2')],
          later,
        ),
      ).toMatchObject({
        status: 'approved',
        connectionIds: [idOf('connection', 'c-2'), idOf('connection', 'c-3')],
      });
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        connectionIds: [idOf('connection', 'c-2'), idOf('connection', 'c-3')],
      });
      // Past its end, or once revoked, nothing changes.
      const ended = new Date(NOW.getTime() + 2 * HOUR);
      expect(
        await storage.system.permissions.setConnections(
          permission.id,
          OWNER,
          [idOf('connection', 'c-1')],
          ended,
        ),
      ).toBeNull();
      await storage.system.permissions.revoke(permission.id, OWNER, later);
      expect(
        await storage.system.permissions.setConnections(
          permission.id,
          OWNER,
          [idOf('connection', 'c-1')],
          later,
        ),
      ).toBeNull();
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        connectionIds: [idOf('connection', 'c-2'), idOf('connection', 'c-3')],
      });
      expect(
        await storage.system.permissions.setConnections(
          nothing('permission'),
          OWNER,
          [idOf('connection', 'c-1')],
          later,
        ),
      ).toBeNull();
    });

    test("keeps only the exceptions for the holder's assistants", async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const other = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      expect(await storage.system.permissions.assistants([permission.id])).toEqual([]);
      await storage.system.permissions.setAssistant(permission.id, 'claude', 'blocked', null, NOW);
      await storage.system.permissions.setAssistant(
        permission.id,
        'chatgpt',
        'ask',
        [idOf('connection', 'c-1')],
        NOW,
      );
      await storage.system.permissions.setAssistant(
        other.permission.id,
        'claude',
        'allowed',
        [idOf('connection', 'c-1'), idOf('connection', 'c-2'), idOf('connection', 'c-1')],
        NOW,
      );
      const byClient = async (id: Id<'permission'>) =>
        Object.fromEntries(
          (await storage.system.permissions.assistants([id])).map((a) => [a.clientId, a]),
        );
      expect(await byClient(permission.id)).toEqual({
        claude: {
          permissionId: permission.id,
          clientId: 'claude',
          state: 'blocked',
          connectionIds: null,
          updatedAt: NOW,
        },
        // Accounts are kept only with Allowed.
        chatgpt: expect.objectContaining({ state: 'ask', connectionIds: null }),
      });
      expect(await byClient(other.permission.id)).toEqual({
        claude: expect.objectContaining({
          state: 'allowed',
          connectionIds: [idOf('connection', 'c-1'), idOf('connection', 'c-2')],
        }),
      });
      // Changing replaces; plain Allowed removes the row.
      const later = new Date(NOW.getTime() + 1000);
      await storage.system.permissions.setAssistant(permission.id, 'claude', 'ask', null, later);
      await storage.system.permissions.setAssistant(
        permission.id,
        'chatgpt',
        'allowed',
        null,
        later,
      );
      expect(await storage.system.permissions.assistants([permission.id])).toEqual([
        expect.objectContaining({ clientId: 'claude', state: 'ask', updatedAt: later }),
      ]);
      expect(
        (
          await storage.system.permissions.assistants([
            permission.id,
            other.permission.id,
            nothing('permission'),
          ])
        ).length,
      ).toBe(2);
      expect(await storage.system.permissions.assistants([nothing('permission')])).toEqual([]);
    });

    test("keeps a person's own assistants' settings per kind of data on an account (D187)", async () => {
      const work = await storage.system.connections.save(account());
      const home = await storage.system.connections.save(account({ subject: 'g-2' }));
      const key = (connectionId: Id<'connection'>, kind: string, clientId = 'claude') => ({
        userId: OWNER,
        clientId,
        connectionId,
        kind,
      });
      expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([]);
      await storage.system.permissions.setOwnAccess(key(work.id, 'calendar'), 'blocked', NOW);
      await storage.system.permissions.setOwnAccess(key(work.id, 'email'), 'ask', NOW);
      await storage.system.permissions.setOwnAccess(key(home.id, 'email', 'chatgpt'), 'ask', NOW);
      // Allowed is the default and stores nothing.
      await storage.system.permissions.setOwnAccess(key(home.id, 'calendar'), 'allowed', NOW);
      expect(await storage.system.permissions.ownAccess(OWNER, 'claude')).toEqual(
        expect.arrayContaining([
          { ...key(work.id, 'calendar'), state: 'blocked', updatedAt: NOW },
          { ...key(work.id, 'email'), state: 'ask', updatedAt: NOW },
        ]),
      );
      expect(await storage.system.permissions.ownAccess(OWNER, 'claude')).toHaveLength(2);
      expect(await storage.system.permissions.ownAccess(OWNER)).toHaveLength(3);
      expect(await storage.system.permissions.ownAccess(OTHER)).toEqual([]);
      // Changing replaces it; Allowed removes it.
      const later = new Date(NOW.getTime() + 1000);
      await storage.system.permissions.setOwnAccess(key(work.id, 'calendar'), 'ask', later);
      await storage.system.permissions.setOwnAccess(key(work.id, 'email'), 'allowed', later);
      expect(await storage.system.permissions.ownAccess(OWNER, 'claude')).toEqual([
        { ...key(work.id, 'calendar'), state: 'ask', updatedAt: later },
      ]);
      // As the person sees their own.
      const mine = storage.as(OWNER).permissions;
      await mine.setOwnAccess('claude', home.id, 'email', 'blocked', later);
      expect(await mine.ownAccess('claude')).toHaveLength(2);
      expect(await storage.as(OTHER).permissions.ownAccess()).toEqual([]);
      // Removing the account removes its settings.
      await storage.system.connections.remove(OWNER, home.id);
      expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([
        { ...key(work.id, 'calendar'), state: 'ask', updatedAt: later },
      ]);
      await harness.deleteUser(OWNER);
      expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([]);
    });

    test("keeps a person's tool settings, for all their agents and each agent's own (D263)", async () => {
      const work = await storage.system.connections.save(account());
      const home = await storage.system.connections.save(account({ subject: 'g-2' }));
      const key = (
        connectionId: Id<'connection'>,
        tool: string,
        clientId: string | null = null,
      ) => ({
        userId: OWNER,
        clientId,
        connectionId,
        tool,
      });
      const tools = storage.system.permissions;
      expect(await tools.toolSettings(OWNER)).toEqual([]);
      await tools.setToolSetting(key(work.id, 'email.send'), 'allowed', NOW);
      await tools.setToolSetting(key(work.id, 'calendar.events:details'), 'blocked', NOW);
      await tools.setToolSetting(key(work.id, 'email.send', 'claude'), 'ask', NOW);
      await tools.setToolSetting(key(home.id, 'email.read', 'chatgpt'), 'blocked', NOW);
      // For all agents, and every agent's own.
      expect(await tools.toolSettings(OWNER)).toHaveLength(4);
      // For all agents, and only this agent's own.
      expect(await tools.toolSettings(OWNER, 'claude')).toEqual(
        expect.arrayContaining([
          { ...key(work.id, 'email.send'), state: 'allowed', updatedAt: NOW },
          { ...key(work.id, 'calendar.events:details'), state: 'blocked', updatedAt: NOW },
          { ...key(work.id, 'email.send', 'claude'), state: 'ask', updatedAt: NOW },
        ]),
      );
      expect(await tools.toolSettings(OWNER, 'claude')).toHaveLength(3);
      expect(await tools.toolSettings(OTHER)).toEqual([]);
      // Changing replaces it; null removes it.
      const later = new Date(NOW.getTime() + 1000);
      await tools.setToolSetting(key(work.id, 'email.send'), 'blocked', later);
      await tools.setToolSetting(key(work.id, 'email.send', 'claude'), null, later);
      await tools.setToolSetting(key(work.id, 'calendar.events:details'), null, later);
      expect(await tools.toolSettings(OWNER, 'claude')).toEqual([
        { ...key(work.id, 'email.send'), state: 'blocked', updatedAt: later },
      ]);
      // Carrying adds only where nothing is set.
      await tools.carryTools(
        [
          { ...key(work.id, 'email.send'), state: 'ask' },
          { ...key(work.id, 'email.read'), state: 'ask' },
          { ...key(work.id, 'email.read', 'claude'), state: 'blocked' },
        ],
        later,
      );
      expect(await tools.toolSettings(OWNER, 'claude')).toEqual(
        expect.arrayContaining([
          { ...key(work.id, 'email.send'), state: 'blocked', updatedAt: later },
          { ...key(work.id, 'email.read'), state: 'ask', updatedAt: later },
          { ...key(work.id, 'email.read', 'claude'), state: 'blocked', updatedAt: later },
        ]),
      );
      // As the person sees their own.
      const mine = storage.as(OWNER).permissions;
      await mine.setToolSetting('claude', home.id, 'email.send', 'allowed', later);
      expect(await mine.toolSettings('claude')).toHaveLength(4);
      expect(await storage.as(OTHER).permissions.toolSettings()).toEqual([]);
      // Removing the account removes its settings.
      await storage.system.connections.remove(OWNER, home.id);
      expect(await tools.toolSettings(OWNER)).toHaveLength(3);
      await harness.deleteUser(OWNER);
      expect(await tools.toolSettings(OWNER)).toEqual([]);
    });

    test("keeps a person's assistants' settings on what each person shares, per kind (D187)", async () => {
      const key = (ownerId: Id<'user'>, kind: string, clientId = 'claude') => ({
        userId: OTHER,
        clientId,
        ownerId,
        kind,
      });
      await storage.system.permissions.setSharedAccess(key(OWNER, 'email'), 'blocked', NOW);
      await storage.system.permissions.setSharedAccess(key(OWNER, 'calendar'), 'ask', NOW);
      await storage.system.permissions.setSharedAccess(
        key(OWNER, 'email', 'chatgpt'),
        'allowed',
        NOW,
      );
      expect(await storage.system.permissions.sharedAccess(OTHER, 'claude')).toEqual([
        { ...key(OWNER, 'calendar'), state: 'ask', updatedAt: NOW },
        { ...key(OWNER, 'email'), state: 'blocked', updatedAt: NOW },
      ]);
      expect(await storage.system.permissions.sharedAccess(OTHER, 'chatgpt')).toEqual([]);
      const later = new Date(NOW.getTime() + 1000);
      await storage.system.permissions.setSharedAccess(key(OWNER, 'email'), 'allowed', later);
      await storage
        .as(OTHER)
        .permissions.setSharedAccess('claude', OWNER, 'calendar', 'blocked', later);
      expect(await storage.as(OTHER).permissions.sharedAccess()).toEqual([
        { ...key(OWNER, 'calendar'), state: 'blocked', updatedAt: later },
      ]);
      expect(await storage.as(OWNER).permissions.sharedAccess()).toEqual([]);
      // Either person's account going takes the setting with it.
      await harness.deleteUser(OWNER);
      expect(await storage.system.permissions.sharedAccess(OTHER)).toEqual([]);
    });

    test('lists exceptions until carried, and carries them, never loosening', async () => {
      const work = await storage.system.connections.save(account());
      const approved = async (holderId: Id<'user'>, termsKey: string) => {
        const { permission } = await storage.system.permissions.request(
          ask({ holderId, termsKey }),
          NOW,
        );
        return (await storage.system.permissions.approve(
          permission.id,
          OWNER,
          decision({ connectionIds: [work.id] }),
          NOW,
        ))!;
      };
      const first = await approved(OWNER, 'own-1');
      const second = await approved(OWNER, 'own-2');
      const theirs = await approved(OTHER, 'theirs');
      await storage.system.permissions.setAssistant(first.id, 'claude', 'ask', null, NOW);
      await storage.system.permissions.setAssistant(second.id, 'claude', 'blocked', null, NOW);
      await storage.system.permissions.setAssistant(theirs.id, 'claude', 'ask', null, NOW);
      const found = await storage.system.permissions.limitsToCarry();
      expect(found.map((f) => f.permission.id).sort()).toEqual(
        [first.id, second.id, theirs.id].sort(),
      );
      expect(found.find((f) => f.permission.id === first.id)).toMatchObject({
        permission: { ownerId: OWNER, holderId: OWNER, connectionIds: [work.id] },
        limit: { clientId: 'claude', state: 'ask', connectionIds: null },
      });
      const own = { userId: OWNER, clientId: 'claude', connectionId: work.id, kind: 'calendar' };
      const shared = { userId: OTHER, clientId: 'claude', ownerId: OWNER, kind: 'calendar' };
      const later = new Date(NOW.getTime() + 1000);
      await storage.system.permissions.carryLimits(
        {
          own: [
            { ...own, state: 'blocked' },
            { ...own, state: 'ask' },
          ],
          shared: [{ ...shared, state: 'ask' }],
        },
        [
          { permissionId: first.id, clientId: 'claude' },
          { permissionId: theirs.id, clientId: 'claude' },
        ],
        later,
      );
      expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([
        { ...own, state: 'blocked', updatedAt: later },
      ]);
      expect(await storage.system.permissions.sharedAccess(OTHER)).toEqual([
        { ...shared, state: 'ask', updatedAt: later },
      ]);
      // Carried ones are not listed again, and their rows stay for an older release.
      expect(
        (await storage.system.permissions.limitsToCarry()).map((f) => f.permission.id),
      ).toEqual([second.id]);
      expect(await storage.system.permissions.assistants([first.id])).toEqual([
        expect.objectContaining({ clientId: 'claude', state: 'ask' }),
      ]);
      // A setting already there is never loosened, and a stricter one wins.
      await storage.system.permissions.carryLimits(
        { own: [{ ...own, state: 'ask' }], shared: [{ ...shared, state: 'blocked' }] },
        [{ permissionId: second.id, clientId: 'claude' }],
        later,
      );
      expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([
        { ...own, state: 'blocked', updatedAt: later },
      ]);
      expect(await storage.system.permissions.sharedAccess(OTHER)).toEqual([
        { ...shared, state: 'blocked', updatedAt: later },
      ]);
      expect(await storage.system.permissions.limitsToCarry()).toEqual([]);
      await storage.system.permissions.carryLimits({ own: [], shared: [] }, [], later);
    });

    test('has the owner check each result of a live permission from now on', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(await storage.system.permissions.checkEach(permission.id, OWNER, NOW)).toBeNull();
      await storage.system.permissions.approve(
        permission.id,
        OWNER,
        decision({ validUntil: new Date(NOW.getTime() + 48 * HOUR) }),
        NOW,
      );
      expect(await storage.system.permissions.checkEach(permission.id, OTHER, NOW)).toBeNull();
      const approved = (await storage.system.permissions.get(permission.id))!;
      const checked = await storage.system.permissions.checkEach(permission.id, OWNER, NOW);
      expect(checked).toEqual({
        ...approved,
        terms: { ...approved.terms, before_release: true },
      });
      expect((await storage.system.permissions.get(permission.id))!.terms.before_release).toBe(
        true,
      );
      // Once is enough, and an ended permission does not change.
      expect(await storage.system.permissions.checkEach(permission.id, OWNER, NOW)).toBeNull();
      const other = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.approve(other.permission.id, OWNER, decision(), NOW);
      await storage.system.permissions.revoke(other.permission.id, OWNER, NOW);
      expect(
        await storage.system.permissions.checkEach(other.permission.id, OWNER, NOW),
      ).toBeNull();
      expect(
        await storage.system.permissions.checkEach(nothing('permission'), OWNER, NOW),
      ).toBeNull();
    });

    test('shares fewer parts of a live permission, for its owner only', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(
        await storage.system.permissions.shareFewer(permission.id, OWNER, ['id'], NOW),
      ).toBeNull();
      await storage.system.permissions.approve(permission.id, OWNER, decision(), NOW);
      expect(
        await storage.system.permissions.shareFewer(permission.id, OTHER, ['id'], NOW),
      ).toBeNull();
      const approved = (await storage.system.permissions.get(permission.id))!;
      const fewer = await storage.system.permissions.shareFewer(
        permission.id,
        OWNER,
        ['id', 'title'],
        NOW,
      );
      expect(fewer).toEqual({
        ...approved,
        terms: { ...approved.terms, returned_fields: ['id', 'title'] },
      });
      expect(await storage.system.permissions.get(permission.id)).toEqual(fewer);
      await storage.system.permissions.revoke(permission.id, OWNER, NOW);
      expect(
        await storage.system.permissions.shareFewer(permission.id, OWNER, ['id'], NOW),
      ).toBeNull();
      expect(
        await storage.system.permissions.shareFewer(nothing('permission'), OWNER, ['id'], NOW),
      ).toBeNull();
    });

    test('ends a live permission sooner, for its owner only, never later', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(1), NOW),
      ).toBeNull();
      await storage.system.permissions.approve(
        permission.id,
        OWNER,
        decision({ validUntil: at(48) }),
        NOW,
      );
      expect(
        await storage.system.permissions.endSooner(permission.id, OTHER, at(1), NOW),
      ).toBeNull();
      // Not later, not the same end, and not in the past.
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(49), NOW),
      ).toBeNull();
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(48), NOW),
      ).toBeNull();
      expect(await storage.system.permissions.endSooner(permission.id, OWNER, NOW, NOW)).toBeNull();
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(24), NOW),
      ).toMatchObject({
        status: 'approved',
        validUntil: at(24),
      });
      expect((await storage.system.permissions.get(permission.id))!.validUntil).toEqual(at(24));
      // Past its end, or once revoked, nothing changes.
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(26), at(25)),
      ).toBeNull();
      await storage.system.permissions.revoke(permission.id, OWNER, at(1));
      expect(
        await storage.system.permissions.endSooner(permission.id, OWNER, at(2), at(1)),
      ).toBeNull();
      expect(
        await storage.system.permissions.endSooner(nothing('permission'), OWNER, at(2), NOW),
      ).toBeNull();

      // A permission with no end may be given one.
      const forever = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.approve(
        forever.permission.id,
        OWNER,
        decision({ validUntil: null }),
        NOW,
      );
      expect(
        await storage.system.permissions.endSooner(forever.permission.id, OWNER, at(5), NOW),
      ).toMatchObject({ validUntil: at(5) });
    });

    test('creates a request, and a second ask for the same thing joins it', async () => {
      const first = await storage.system.permissions.request(ask(), NOW);
      expect(first.created).toBe(true);
      expect(first.permission).toMatchObject({
        ...ask(),
        status: 'pending',
        once: false,
        validUntil: null,
        connectionIds: [],
        uses: 0,
        decidedAt: null,
      });
      const again = await storage.system.permissions.request(ask({ purpose: 'Other words' }), NOW);
      expect(again).toEqual({ permission: first.permission, created: false });
      const other = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      expect(other.created).toBe(true);
      expect(await storage.system.permissions.get(first.permission.id)).toEqual(first.permission);
      expect(await storage.system.permissions.get(nothing('permission'))).toBeNull();
    });

    test('a lapsed request is expired by the next ask for the same thing', async () => {
      const first = await storage.system.permissions.request(ask(), NOW);
      const later = new Date(NOW.getTime() + 25 * HOUR);
      expect(
        await storage.system.permissions.approve(first.permission.id, OWNER, decision(), later),
      ).toBeNull();
      const second = await storage.system.permissions.request(
        ask({ requestExpiresAt: new Date(later.getTime() + HOUR) }),
        later,
      );
      expect(second.created).toBe(true);
      expect(await storage.system.permissions.get(first.permission.id)).toMatchObject({
        status: 'expired',
      });
    });

    test('only the owner approves or denies, once', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(
        await storage.system.permissions.approve(permission.id, OTHER, decision(), NOW),
      ).toBeNull();
      const approved = await storage.system.permissions.approve(
        permission.id,
        OWNER,
        decision(),
        NOW,
      );
      expect(approved).toMatchObject({ status: 'approved', ...decision(), decidedAt: NOW });
      expect(await storage.system.permissions.deny(permission.id, OWNER, NOW)).toBeNull();
      expect(
        await storage.system.permissions.approve(permission.id, OWNER, decision(), NOW),
      ).toBeNull();

      const next = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      expect(await storage.system.permissions.deny(next.permission.id, OTHER, NOW)).toBeNull();
      expect(await storage.system.permissions.deny(next.permission.id, OWNER, NOW)).toMatchObject({
        status: 'denied',
        decisionNote: null,
      });
    });

    test('keeps the owner’s note on denying or approving', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(permission.decisionNote).toBeNull();
      expect(
        await storage.system.permissions.deny(permission.id, OWNER, NOW, 'Not this week'),
      ).toMatchObject({ status: 'denied', decisionNote: 'Not this week' });
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        decisionNote: 'Not this week',
      });
      // A second answer changes nothing, the note included.
      expect(await storage.system.permissions.deny(permission.id, OWNER, NOW, 'Again')).toBeNull();
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        decisionNote: 'Not this week',
      });

      const next = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      expect(
        await storage.system.permissions.approve(
          next.permission.id,
          OWNER,
          { ...decision(), decisionNote: 'Only for the trip' },
          NOW,
        ),
      ).toMatchObject({ status: 'approved', decisionNote: 'Only for the trip' });
    });

    test('an approval may add the owner’s own choices to the terms', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const terms = { ...permission.terms, attachment_downloads: true };
      expect(
        await storage.system.permissions.approve(
          permission.id,
          OWNER,
          { ...decision(), terms },
          NOW,
        ),
      ).toMatchObject({ status: 'approved', terms, termsKey: permission.termsKey });
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({ terms });
    });

    test('lists live permissions until they end', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.approve(permission.id, OWNER, decision(), NOW);
      const query = { ownerId: OWNER, holderId: OTHER, capability: 'calendar.events' };
      expect((await storage.system.permissions.live(query, NOW)).map((p) => p.id)).toEqual([
        permission.id,
      ]);
      expect(await storage.system.permissions.live({ ...query, holderId: OWNER }, NOW)).toEqual([]);
      expect(
        await storage.system.permissions.live(query, new Date(NOW.getTime() + 48 * HOUR)),
      ).toEqual([]);
    });

    test('a permission with no end stays live', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      await storage.system.permissions.approve(
        permission.id,
        OWNER,
        decision({ validUntil: null }),
        NOW,
      );
      const query = { ownerId: OWNER, holderId: OTHER, capability: 'calendar.events' };
      const years = new Date(NOW.getTime() + 5 * 365 * 24 * HOUR);
      expect(await storage.system.permissions.live(query, years)).toHaveLength(1);
    });

    test('either party revokes a live permission; nobody else can', async () => {
      await harness.addUser(THIRD, 'third@example.com');
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(await storage.system.permissions.revoke(permission.id, OWNER, NOW)).toBeNull();
      await storage.system.permissions.approve(permission.id, OWNER, decision(), NOW);
      expect(await storage.system.permissions.revoke(permission.id, THIRD, NOW)).toBeNull();
      expect(await storage.system.permissions.revoke(permission.id, OTHER, NOW)).toMatchObject({
        status: 'revoked',
        endedAt: NOW,
        endedBy: OTHER,
        revokeReason: null,
      });
      expect(await storage.system.permissions.revoke(permission.id, OWNER, NOW)).toBeNull();
    });

    test('keeps the reason a permission was revoked, and only the first', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      await storage.system.permissions.approve(permission.id, OWNER, decision(), NOW);
      expect(
        await storage.system.permissions.revoke(permission.id, OWNER, NOW, 'Trip is over'),
      ).toMatchObject({ status: 'revoked', endedBy: OWNER, revokeReason: 'Trip is over' });
      expect(
        await storage.system.permissions.revoke(permission.id, OTHER, NOW, 'Changed my mind'),
      ).toBeNull();
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        endedBy: OWNER,
        revokeReason: 'Trip is over',
      });
    });

    test('the holder withdraws a waiting request', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      expect(await storage.system.permissions.withdraw(permission.id, OWNER, NOW)).toBeNull();
      expect(await storage.system.permissions.withdraw(permission.id, OTHER, NOW)).toMatchObject({
        status: 'withdrawn',
        endedBy: OTHER,
      });
      const again = await storage.system.permissions.request(ask(), NOW);
      expect(again.created).toBe(true);
    });

    test('lapses an owner’s waiting requests, or only one holder’s', async () => {
      await harness.addUser(THIRD, 'third@example.com');
      const fromOther = await storage.system.permissions.request(ask(), NOW);
      const fromThird = await storage.system.permissions.request(ask({ holderId: THIRD }), NOW);
      const approved = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.approve(approved.permission.id, OWNER, decision(), NOW);
      const toOther = await storage.system.permissions.request(
        ask({ ownerId: OTHER, holderId: THIRD }),
        NOW,
      );
      const later = new Date(NOW.getTime() + HOUR);
      const lapsed = await storage.system.permissions.lapse(
        { ownerId: OWNER, holderId: OTHER },
        later,
      );
      expect(lapsed.map((p) => p.id)).toEqual([fromOther.permission.id]);
      expect(lapsed[0]).toMatchObject({ status: 'expired', requestExpiresAt: later });
      expect(await storage.system.permissions.get(fromThird.permission.id)).toMatchObject({
        status: 'pending',
      });
      expect(
        (await storage.system.permissions.lapse({ ownerId: OWNER }, later)).map((p) => p.id),
      ).toEqual([fromThird.permission.id]);
      expect(await storage.system.permissions.get(approved.permission.id)).toMatchObject({
        status: 'approved',
      });
      expect(await storage.system.permissions.get(toOther.permission.id)).toMatchObject({
        status: 'pending',
      });
      expect(await storage.system.permissions.lapse({ ownerId: OWNER }, later)).toEqual([]);
    });

    test('counts uses, and a one-time permission works once', async () => {
      const ongoing = await storage.system.permissions.request(ask(), NOW);
      await storage.system.permissions.approve(ongoing.permission.id, OWNER, decision(), NOW);
      await storage.system.permissions.use(ongoing.permission.id, NOW);
      expect(await storage.system.permissions.use(ongoing.permission.id, NOW)).toMatchObject({
        uses: 2,
        lastUsedAt: NOW,
      });

      const once = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.approve(
        once.permission.id,
        OWNER,
        decision({ once: true }),
        NOW,
      );
      const tries = await Promise.all([
        storage.system.permissions.use(once.permission.id, NOW),
        storage.system.permissions.use(once.permission.id, NOW),
      ]);
      expect(tries.filter((t) => t !== null)).toHaveLength(1);
      expect(
        await storage.system.permissions.use(
          ongoing.permission.id,
          new Date(NOW.getTime() + 48 * HOUR),
        ),
      ).toBeNull();
    });

    test('counts the holder’s waiting requests', async () => {
      await storage.system.permissions.request(ask(), NOW);
      const second = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      await storage.system.permissions.deny(second.permission.id, OWNER, NOW);
      await storage.system.permissions.request(
        ask({ termsKey: 'key-3', requestExpiresAt: new Date(NOW.getTime() + 1000) }),
        NOW,
      );
      expect(await storage.system.permissions.pendingCount(OTHER, NOW)).toBe(2);
      expect(
        await storage.system.permissions.pendingCount(OTHER, new Date(NOW.getTime() + 2000)),
      ).toBe(1);
      expect(await storage.system.permissions.pendingCount(OWNER, NOW)).toBe(0);
    });

    test('finds the owner’s approvals of the same request from one assistant since a time', async () => {
      const query = {
        ownerId: OWNER,
        holderId: OTHER,
        capability: 'calendar.events',
        termsKey: 'key-1',
        requestedBy: 'client-1',
      };
      const approveAt = async (at: Date, overrides: Partial<NewPermissionRequest> = {}) => {
        const { permission } = await storage.system.permissions.request(ask(overrides), at);
        return (await storage.system.permissions.approve(
          permission.id,
          OWNER,
          decision({ validUntil: new Date(at.getTime() + HOUR) }),
          at,
        ))!;
      };
      const old = await approveAt(new Date(NOW.getTime() - 40 * 24 * HOUR));
      const recent = await approveAt(new Date(NOW.getTime() - 2 * 24 * HOUR));
      const since = new Date(NOW.getTime() - 30 * 24 * HOUR);
      // Ended by time, it still counts; one approved before `since` does not.
      expect(
        (await storage.system.permissions.approvedSince(query, since)).map((p) => p.id),
      ).toEqual([recent.id]);
      const newest = await approveAt(NOW);
      expect(
        (await storage.system.permissions.approvedSince(query, since)).map((p) => p.id),
      ).toEqual([newest.id, recent.id]);
      expect(
        (await storage.system.permissions.approvedSince(query, new Date(0))).map((p) => p.id),
      ).toEqual([newest.id, recent.id, old.id]);
      // Taken back, it no longer counts.
      await storage.system.permissions.revoke(newest.id, OWNER, NOW);
      expect(
        (await storage.system.permissions.approvedSince(query, since)).map((p) => p.id),
      ).toEqual([recent.id]);
      // Another assistant, another request, a denial or one waiting never counts.
      await approveAt(NOW, { requestedBy: 'client-2' });
      await approveAt(NOW, { termsKey: 'key-2' });
      const denied = await storage.system.permissions.request(ask(), NOW);
      await storage.system.permissions.deny(denied.permission.id, OWNER, NOW);
      await storage.system.permissions.request(ask(), NOW);
      expect(
        (await storage.system.permissions.approvedSince(query, since)).map((p) => p.id),
      ).toEqual([recent.id]);
      expect(
        await storage.system.permissions.approvedSince({ ...query, holderId: THIRD }, since),
      ).toEqual([]);
    });

    test('lists what a person owns or holds, newest first', async () => {
      const first = await storage.system.permissions.request(ask(), NOW);
      const second = await storage.system.permissions.request(
        ask({ termsKey: 'key-2' }),
        new Date(NOW.getTime() + 1000),
      );
      const mine = await storage.system.permissions.list({ ownerId: OWNER });
      expect(mine.map((p) => p.id)).toEqual([second.permission.id, first.permission.id]);
      expect(await storage.system.permissions.list({ holderId: OTHER })).toHaveLength(2);
      expect(await storage.system.permissions.list({ ownerId: OTHER })).toEqual([]);
    });

    test('deleting either person deletes their permissions', async () => {
      await storage.system.permissions.request(ask(), NOW);
      await harness.deleteUser(OTHER);
      expect(await storage.system.permissions.list({ ownerId: OWNER })).toEqual([]);
    });

    test('access log entries keep who asked and under which permission', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      await storage.system.accessLog.record({
        ownerId: OWNER,
        actor: 'client-1',
        requesterId: OTHER,
        permissionId: permission.id,
        capability: 'calendar.events',
        connectionId: null,
        outcome: 'ok',
        records: 1,
      });
      expect(await storage.system.accessLog.list(OWNER)).toMatchObject([
        { requesterId: OTHER, permissionId: permission.id },
      ]);
      await storage.system.accessLog.record({
        ownerId: OTHER,
        actor: 'client-2',
        requesterId: OTHER,
        capability: 'calendar.events',
        connectionId: null,
        outcome: 'ok',
        records: 2,
      });
      // The holder's view: only what they asked of other people.
      expect(await storage.system.accessLog.listAsked(OTHER)).toMatchObject([
        { ownerId: OWNER, requesterId: OTHER, records: 1 },
      ]);
      expect(await storage.system.accessLog.listAsked(OWNER)).toEqual([]);
      await harness.deleteUser(OTHER);
      expect(await storage.system.accessLog.list(OWNER)).toMatchObject([
        { requesterId: null, permissionId: null },
      ]);
    });

    test('pages the entries under permissions, newest first', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const other = await storage.system.permissions.request(ask({ termsKey: 'key-2' }), NOW);
      const saved = await storage.system.connections.save(account());
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      const base = {
        ownerId: OWNER,
        actor: 'client-1',
        requesterId: OTHER,
        capability: 'calendar.events',
        connectionId: saved.id,
        records: 1,
      };
      for (const [minutes, outcome, permissionId] of [
        [0, 'ok', permission.id],
        [1, 'not_connected', permission.id],
        [1, 'ok', other.permission.id],
        [2, 'ok', null],
      ] as const)
        await storage.system.accessLog.record({ ...base, outcome, permissionId, at: at(minutes) });
      await storage.system.accessLog.record({
        ...base,
        outcome: 'ok',
        permissionId: permission.id,
        template: 'calendar.read@1',
        bytes: 120,
        latencyMs: 40,
        traceId: 'trace-1',
        at: at(3),
      });

      const all = await storage.system.accessLog.page({ ownerId: OWNER, limit: 10 });
      // The owner's own use, under no permission, is left out.
      expect(all).toHaveLength(4);
      expect(all[0]).toMatchObject({
        template: 'calendar.read@1',
        bytes: 120,
        latencyMs: 40,
        traceId: 'trace-1',
      });
      expect(all[3]).toMatchObject({ template: null, bytes: 0, latencyMs: null, traceId: null });
      expect(all.map((e) => e.at.getTime())).toEqual([at(3), at(1), at(1), at(0)].map(Number));

      // Two entries share a time; paging after the first never skips the second.
      const first = await storage.system.accessLog.page({ ownerId: OWNER, limit: 2 });
      const rest = await storage.system.accessLog.page({
        ownerId: OWNER,
        limit: 10,
        before: { at: first[1]!.at, id: first[1]!.id },
      });
      expect([...first, ...rest].map((e) => e.id)).toEqual(all.map((e) => e.id));

      const page = (filter: Omit<AccessLogFilter, 'limit'>) =>
        storage.system.accessLog.page({ ...filter, limit: 10 }).then((rows) => rows.length);
      expect(await page({ requesterId: OTHER })).toBe(4);
      expect(await page({ requesterId: OWNER })).toBe(0);
      expect(await page({ ownerId: OWNER, permissionId: other.permission.id })).toBe(1);
      expect(await page({ permissionId: permission.id })).toBe(3);
      expect(await page({ ownerId: OWNER, outcomes: ['ok'] })).toBe(3);
      expect(await page({ ownerId: OWNER, exceptOutcomes: ['ok'] })).toBe(1);
      expect(await page({ ownerId: OWNER, since: at(1), until: at(3) })).toBe(2);
      expect(await page({ connectionId: saved.id, capabilities: ['email.search'] })).toBe(0);
      expect(await page({ connectionId: saved.id, capabilities: ['calendar.events'] })).toBe(4);

      // A use the server approved itself keeps its tool and note (D264), found by agent and by that.
      await storage.system.accessLog.record({
        ...base,
        actor: 'client-2',
        outcome: 'ok',
        permissionId: permission.id,
        auto: { tool: 'calendar.events', note: 'Busy times only' },
        at: at(4),
      });
      const [approved] = await storage.system.accessLog.page({ ownerId: OWNER, limit: 1 });
      expect(approved).toMatchObject({
        actor: 'client-2',
        auto: { tool: 'calendar.events', note: 'Busy times only' },
      });
      expect(all[0]!.auto).toBeNull();
      expect(await page({ ownerId: OWNER, auto: true })).toBe(1);
      expect(await page({ ownerId: OWNER, actor: 'client-1' })).toBe(4);
      expect(await page({ ownerId: OWNER, actor: 'client-2', auto: true })).toBe(1);
    });

    test('when each assistant last asked', async () => {
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      for (const [actor, minutes, requesterId] of [
        ['client-1', 0, OTHER],
        ['client-1', 5, OTHER],
        ['client-2', 3, OTHER],
        ['client-3', 9, OWNER],
      ] as const)
        await storage.system.accessLog.record({
          ownerId: OWNER,
          actor,
          requesterId,
          capability: 'calendar.events',
          connectionId: null,
          outcome: 'ok',
          records: null,
          at: at(minutes),
        });
      expect(await storage.system.accessLog.lastUses(OTHER)).toEqual(
        new Map([
          ['client-1', at(5)],
          ['client-2', at(3)],
        ]),
      );
    });

    test('when each assistant last used each permission', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      for (const [actor, minutes, outcome, permissionId] of [
        ['client-1', 0, 'ok', permission.id],
        ['client-1', 5, 'ok', permission.id],
        ['client-1', 7, 'denied', permission.id],
        ['client-2', 9, 'ok', null],
      ] as const)
        await storage.system.accessLog.record({
          ownerId: OWNER,
          actor,
          requesterId: OTHER,
          permissionId,
          capability: 'calendar.events',
          connectionId: null,
          outcome,
          records: null,
          at: at(minutes),
        });
      expect(
        await storage.system.accessLog.lastUsesOn([permission.id, nothing('permission')]),
      ).toEqual(new Map([[`${permission.id} client-1`, at(5)]]));
      expect(await storage.system.accessLog.lastUsesOn([])).toEqual(new Map());
    });

    test('uses in a window, for either side, optionally under one permission', async () => {
      const { permission } = await storage.system.permissions.request(ask(), NOW);
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      const use = (
        minutes: number,
        outcome: string,
        permissionId: Id<'permission'> | null = null,
      ) =>
        storage.system.accessLog.record({
          ownerId: OWNER,
          actor: 'client-1',
          requesterId: OTHER,
          permissionId,
          capability: 'calendar.events',
          connectionId: null,
          outcome,
          records: null,
          at: at(minutes),
        });
      await use(-1, 'ok');
      await use(0, 'ok', permission.id);
      await use(5, 'denied');
      await use(10, 'ok');
      const window = { since: at(0), until: at(10) };
      expect(await storage.system.accessLog.uses(OWNER, { role: 'owner', ...window })).toEqual([
        { at: at(0), outcome: 'ok', counterpart: OTHER, viaLink: false },
        { at: at(5), outcome: 'denied', counterpart: OTHER, viaLink: false },
      ]);
      expect(
        await storage.system.accessLog.uses(OTHER, { role: 'requester', ...window }),
      ).toMatchObject([{ counterpart: OWNER }, { counterpart: OWNER }]);
      expect(
        await storage.system.accessLog.uses(OWNER, {
          role: 'owner',
          ...window,
          permissionId: permission.id,
        }),
      ).toHaveLength(1);
      expect(await storage.system.accessLog.uses(OTHER, { role: 'owner', ...window })).toEqual([]);
    });
  });
}

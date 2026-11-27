import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { NewInvite, Storage } from '../src/index.ts';
import { idOf, type Id } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OWNER, OTHER, THIRD, account } from './harness.ts';

const nothingUser = idOf('user', 'nobody-here');

/** People's names for each other. */
export function nicknames(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('nicknames', () => {
    test('one per person named, found in any case, and gone with either account', async () => {
      expect(await storage.system.nicknames.list(OWNER)).toEqual([]);
      await storage.system.nicknames.set(OWNER, OTHER, 'Mum');
      await storage.system.nicknames.set(OWNER, OTHER, 'Mom');
      expect(await storage.system.nicknames.list(OWNER)).toEqual([
        { targetId: OTHER, nickname: 'Mom' },
      ]);
      expect(await storage.system.nicknames.find(OWNER, 'mom')).toEqual([OTHER]);
      expect(await storage.system.nicknames.find(OTHER, 'mom')).toEqual([]);
      await storage.system.nicknames.set(OWNER, OTHER, null);
      expect(await storage.system.nicknames.list(OWNER)).toEqual([]);
      await storage.system.nicknames.set(OWNER, OTHER, 'Mom');
      await harness.deleteUser(OTHER);
      expect(await storage.system.nicknames.list(OWNER)).toEqual([]);
    });
  });
}

/** Usernames held for deleted people. */
export function reservedUsernames(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('reserved usernames', () => {
    test('keeps a username reserved until its time', async () => {
      harness.setNow(NOW);
      expect(await storage.system.reservedUsernames.isReserved('ada')).toBe(false);
      await storage.system.reservedUsernames.reserve('ada', new Date(NOW.getTime() + 60_000));
      expect(await storage.system.reservedUsernames.isReserved('ada')).toBe(true);
      expect(await storage.system.reservedUsernames.isReserved('grace')).toBe(false);
      harness.setNow(new Date(NOW.getTime() + 61_000));
      expect(await storage.system.reservedUsernames.isReserved('ada')).toBe(false);
    });

    test('keeps the later time when reserved again', async () => {
      harness.setNow(NOW);
      await storage.system.reservedUsernames.reserve('ada', new Date(NOW.getTime() + 120_000));
      await storage.system.reservedUsernames.reserve('ada', new Date(NOW.getTime() + 60_000));
      harness.setNow(new Date(NOW.getTime() + 90_000));
      expect(await storage.system.reservedUsernames.isReserved('ada')).toBe(true);
      await storage.system.reservedUsernames.reserve('ada', new Date(NOW.getTime() + 180_000));
      harness.setNow(new Date(NOW.getTime() + 150_000));
      expect(await storage.system.reservedUsernames.isReserved('ada')).toBe(true);
    });
  });
}

/** Invites. */
export function invites(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('invites', () => {
    const week = new Date(NOW.getTime() + 7 * 86_400_000);
    const invite = (overrides: Partial<NewInvite> = {}): NewInvite => ({
      email: 'new@example.com',
      role: 'member',
      tokenHash: 'hash-1',
      invitedBy: OWNER,
      expiresAt: week,
      ...overrides,
    });

    test('adds, finds and lists an invite', async () => {
      const added = await storage.system.invites.add(invite(), NOW);
      expect(added).toMatchObject({ ...invite(), createdAt: NOW });
      expect(await storage.system.invites.find('hash-1', NOW)).toEqual(added);
      expect(await storage.system.invites.list(NOW)).toEqual([added]);
      expect(await storage.system.invites.find('hash-2', NOW)).toBeNull();
    });

    test('a new invite for the same address replaces the link', async () => {
      const first = await storage.system.invites.add(invite(), NOW);
      const second = await storage.system.invites.add(
        invite({ tokenHash: 'hash-2', role: 'admin' }),
        NOW,
      );
      expect(second.id).toBe(first.id);
      expect(await storage.system.invites.find('hash-1', NOW)).toBeNull();
      expect(await storage.system.invites.list(NOW)).toEqual([second]);
      expect(second.role).toBe('admin');
    });

    test('takes an invite once', async () => {
      await storage.system.invites.add(invite(), NOW);
      expect(await storage.system.invites.take('hash-1', NOW)).toMatchObject({
        email: 'new@example.com',
      });
      expect(await storage.system.invites.take('hash-1', NOW)).toBeNull();
      expect(await storage.system.invites.list(NOW)).toEqual([]);
    });

    test('ignores expired invites and deletes them on the next add', async () => {
      await storage.system.invites.add(invite({ expiresAt: new Date(NOW.getTime() + 1000) }), NOW);
      const later = new Date(NOW.getTime() + 2000);
      expect(await storage.system.invites.find('hash-1', later)).toBeNull();
      expect(await storage.system.invites.take('hash-1', later)).toBeNull();
      expect(await storage.system.invites.list(later)).toEqual([]);
      await storage.system.invites.add(
        invite({ email: 'b@example.com', tokenHash: 'hash-b' }),
        later,
      );
      expect(await storage.system.invites.list(NOW)).toHaveLength(1);
    });

    test('removes an invite', async () => {
      const added = await storage.system.invites.add(invite(), NOW);
      expect(await storage.system.invites.remove(added.id)).toBe(true);
      expect(await storage.system.invites.remove(added.id)).toBe(false);
    });

    test('keeps an invite when its sender is deleted', async () => {
      await storage.system.invites.add(invite(), NOW);
      await harness.deleteUser(OWNER);
      expect(await storage.system.invites.find('hash-1', NOW)).toMatchObject({ invitedBy: null });
    });
  });
}

/** The people on the server, over Better Auth's own tables (D118). */
export function accounts(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('accounts', () => {
    test('found by ID, email in any case and username, and listed oldest first', async () => {
      await harness.addUser(THIRD, 'Third@Example.com', { username: 'third', role: 'admin' });
      const third = await storage.accounts.find(THIRD);
      expect(third).toMatchObject({
        id: THIRD,
        email: 'Third@Example.com',
        username: 'third',
        role: 'admin',
        usernameConfirmed: false,
        publicProfile: false,
        requireOwnAgentApproval: false,
        locale: 'en-GB',
        timezone: 'Europe/London',
        guest: false,
      });
      expect(third!.createdAt).toBeInstanceOf(Date);
      expect(await storage.accounts.find(nothingUser)).toBeNull();
      expect((await storage.accounts.byEmail('owner@example.com'))?.id).toBe(OWNER);
      expect((await storage.accounts.byEmail(' OWNER@example.com '))?.id).toBe(OWNER);
      expect(await storage.accounts.byEmail('nobody@example.com')).toBeNull();
      expect((await storage.accounts.byUsername('third'))?.id).toBe(THIRD);
      expect(await storage.accounts.byUsername('nobody')).toBeNull();
      expect((await storage.accounts.list()).map((a) => a.id)).toEqual(
        expect.arrayContaining([OWNER, OTHER, THIRD]),
      );
      expect(await storage.accounts.list()).toHaveLength(3);
    });

    test('guests nobody needs any more: no sign-in, account or running permission, nothing open since', async () => {
      const DAY = 86_400_000;
      const before = new Date(NOW.getTime() - 30 * DAY);
      const old = new Date(NOW.getTime() - 60 * DAY);
      const guest = async (id: string, createdAt = old) => {
        await harness.addUser(id, `${id}@example.com`, { guest: true, createdAt });
        return idOf('user', id);
      };
      const idle = await guest('idle');
      expect(await storage.accounts.find(idle)).toMatchObject({ guest: true });
      const recent = await guest('recent', new Date(NOW.getTime() - DAY));
      const signedIn = await guest('signed-in');
      await harness.addSignIn(signedIn, 'credential', 'signed-in');
      const passkey = await guest('passkey');
      await harness.addPasskey(passkey);
      const connected = await guest('connected');
      await storage.system.connections.save(account({ ownerId: connected }));
      const request = (ownerId: Id<'user'>, expires: Date, at = old) =>
        storage.system.permissions.request(
          {
            ownerId,
            holderId: OWNER,
            capability: 'calendar.events',
            terms: { scope: { from: null, to: null } },
            termsKey: `key-${ownerId}`,
            purpose: 'See your calendar',
            requestedBy: null,
            requestExpiresAt: expires,
            askedUntil: null,
          },
          at,
        );
      // Lapsed long ago, declined long ago, still waiting, declined lately.
      const lapsed = await guest('lapsed');
      await request(lapsed, new Date(old.getTime() + DAY));
      const declined = await guest('declined');
      const declinedRequest = await request(declined, NOW);
      await storage.system.permissions.deny(declinedRequest.permission.id, declined, old);
      const waiting = await guest('waiting');
      await request(waiting, new Date(NOW.getTime() + DAY));
      const lately = await guest('lately');
      const latelyRequest = await request(lately, NOW);
      await storage.system.permissions.deny(
        latelyRequest.permission.id,
        lately,
        new Date(NOW.getTime() - DAY),
      );
      // Approved and running: the guest's data is in use.
      const sharing = await guest('sharing');
      const shared = await request(sharing, NOW);
      await storage.system.permissions.approve(
        shared.permission.id,
        sharing,
        { once: false, validUntil: null, connectionIds: [] },
        old,
      );
      // Oldest first, then by ID; `recent` was added too lately.
      expect(await storage.accounts.staleGuests(before, 10)).toEqual([declined, idle, lapsed]);
      expect(await storage.accounts.staleGuests(before, 1)).toEqual([declined]);
      expect(await storage.accounts.staleGuests(new Date(NOW.getTime() + DAY), 10)).toContain(
        recent,
      );
    });

    test('finds accounts whose address was never confirmed, oldest first (D191)', async () => {
      const DAY = 86_400_000;
      const before = new Date(NOW.getTime() - DAY);
      const old = new Date(NOW.getTime() - 2 * DAY);
      const add = async (id: string, emailVerified: boolean, createdAt: Date) => {
        await harness.addUser(id, `${id}@example.com`, { emailVerified, createdAt });
        return idOf('user', id);
      };
      const second = await add('second', false, new Date(old.getTime() + 1000));
      const first = await add('first', false, old);
      await add('confirmed', true, old);
      await add('recent', false, NOW);
      expect(await storage.accounts.unconfirmed(before, 10)).toEqual([first, second]);
      expect(await storage.accounts.unconfirmed(before, 1)).toEqual([first]);
    });

    test('finds stand-ins that never asked anything, oldest first', async () => {
      const DAY = 86_400_000;
      const domain = 'stand-in.test';
      const before = new Date(NOW.getTime() - DAY);
      const old = new Date(NOW.getTime() - 2 * DAY);
      const standIn = async (id: string, createdAt = old) => {
        await harness.addUser(id, `${id}@${domain}`, { createdAt });
        return idOf('user', id);
      };
      const idle = await standIn('idle-stand-in');
      const recent = await standIn('recent-stand-in', NOW);
      const asked = await standIn('asked-stand-in');
      await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: asked,
          capability: 'calendar.events',
          terms: { scope: { from: null, to: null } },
          termsKey: 'key-asked',
          purpose: 'See your calendar',
          requestedBy: null,
          requestExpiresAt: old,
          askedUntil: null,
        },
        old,
      );
      // Nor one someone blocked, so the block holds when they ask again (D144).
      const blocked = await standIn('blocked-stand-in');
      await storage.system.blocks.blockPerson(OWNER, blocked, old);
      // Someone with an address of their own is never one.
      await harness.addUser('local', 'local@example.com', { createdAt: old });
      expect(await storage.accounts.idleStandIns(domain, before, 10)).toEqual([idle]);
      expect(
        await storage.accounts.idleStandIns(domain, new Date(NOW.getTime() + DAY), 10),
      ).toEqual([idle, recent]);
      expect(await storage.accounts.idleStandIns(domain, before, 0)).toEqual([]);
    });

    test('where someone stands with the owner’s approval is kept, and cleared to let them in', async () => {
      expect(await storage.accounts.find(OWNER)).toMatchObject({ approval: null });
      expect(await storage.accounts.setApproval(OWNER, 'pending')).toBe(true);
      expect(await storage.accounts.find(OWNER)).toMatchObject({ approval: 'pending' });
      expect(await storage.accounts.setApproval(OWNER, 'declined')).toBe(true);
      expect((await storage.accounts.list()).find((a) => a.id === OWNER)).toMatchObject({
        approval: 'declined',
      });
      expect(await storage.accounts.setApproval(OWNER, null)).toBe(true);
      expect(await storage.accounts.find(OWNER)).toMatchObject({ approval: null });
      expect(await storage.accounts.setApproval(nothingUser, 'pending')).toBe(false);
    });

    test('roles change, admins are counted, and an account goes with what it owned', async () => {
      expect(await storage.accounts.countAdmins()).toBe(0);
      expect(await storage.accounts.setRole(OWNER, 'admin')).toBe(true);
      expect(await storage.accounts.setRole(nothingUser, 'admin')).toBe(false);
      expect(await storage.accounts.find(OWNER)).toMatchObject({ role: 'admin' });
      expect(await storage.accounts.countAdmins()).toBe(1);
      const saved = await storage.system.connections.save(account());
      expect(await storage.accounts.delete(OWNER)).toBe(true);
      expect(await storage.accounts.delete(OWNER)).toBe(false);
      expect(await storage.accounts.find(OWNER)).toBeNull();
      expect(await storage.system.connections.get(saved.id)).toBeNull();
      expect(await storage.accounts.countAdmins()).toBe(0);
    });

    test('the assistants a person let in, newest first, and a client’s name', async () => {
      await harness.addClient('client-1', 'Claude');
      await harness.addClient('client-2', null);
      expect(await storage.accounts.clientName('client-1')).toBe('Claude');
      expect(await storage.accounts.clientName('client-2')).toBeNull();
      expect(await storage.accounts.clientName('nobody')).toBeNull();
      await harness.addClient('client-3', 'Agent', NOW, ['https://agent.example/callback']);
      expect(await storage.accounts.clientRedirects('client-3')).toEqual([
        'https://agent.example/callback',
      ]);
      expect(await storage.accounts.clientRedirects('client-1')).toEqual([]);
      expect(await storage.accounts.clientRedirects('nobody')).toBeNull();
      await harness.addClient('client-4', 'Agent', NOW, ['http://localhost:1/cb'], 'agent-app');
      expect(
        (await storage.accounts.clients(['client-4', 'client-3', 'nobody'])).sort((a, b) =>
          a.clientId.localeCompare(b.clientId),
        ),
      ).toEqual([
        {
          clientId: 'client-3',
          name: 'Agent',
          softwareId: null,
          redirectUris: ['https://agent.example/callback'],
        },
        {
          clientId: 'client-4',
          name: 'Agent',
          softwareId: 'agent-app',
          redirectUris: ['http://localhost:1/cb'],
        },
      ]);
      expect(await storage.accounts.clients([])).toEqual([]);
      const first = await storage.accounts.addConsent(OWNER, 'client-1', NOW);
      expect(first).toMatchObject({ userId: OWNER, clientId: 'client-1', createdAt: NOW });
      const later = new Date(NOW.getTime() + 60_000);
      const second = await storage.accounts.addConsent(OWNER, 'client-2', later);
      expect((await storage.accounts.consents(OWNER)).map((c) => c.id)).toEqual([
        second.id,
        first.id,
      ]);
      expect(await storage.accounts.consents(OTHER)).toEqual([]);
      expect(await storage.accounts.consent(OWNER, 'client-1')).toEqual(first);
      expect(await storage.accounts.consent(OTHER, 'client-1')).toBeNull();
    });

    test('a provider’s sign-ins found by subject, and forgotten together', async () => {
      expect(await storage.accounts.signedInBy('oidc', 'sub-1')).toBeNull();
      await harness.addSignIn(OWNER, 'oidc', 'sub-1');
      await harness.addSignIn(OTHER, 'oidc', 'sub-2');
      await harness.addSignIn(OTHER, 'credential', OTHER);
      expect(await storage.accounts.signedInBy('oidc', 'sub-1')).toBe(OWNER);
      expect(await storage.accounts.signedInBy('oidc', 'sub-2')).toBe(OTHER);
      expect(await storage.accounts.signedInBy('credential', 'sub-1')).toBeNull();
      expect(await storage.accounts.forgetSignIns('oidc')).toBe(2);
      expect(await storage.accounts.signedInBy('oidc', 'sub-1')).toBeNull();
      expect(await storage.accounts.signedInBy('credential', OTHER)).toBe(OTHER);
    });
  });
}

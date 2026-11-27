import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { PushDeviceInput, NewDeviceAsk, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER } from './harness.ts';

/** Phone app installs. */
export function pushDevices(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('push devices', () => {
    const device = (over: Partial<PushDeviceInput> = {}): PushDeviceInput => ({
      userId: OWNER,
      platform: 'apns',
      appId: 'ai.embassys.app',
      environment: 'production',
      token: 'handle-1',
      publicKey: 'public',
      authSecret: 'secret',
      groups: ['needs_you', 'updates'],
      locale: 'en',
      sessionHash: 'session-1',
      installId: null,
      ...over,
    });

    test('one row per install, refreshed by its platform and token', async () => {
      const first = await storage.system.pushDevices.save(device(), NOW);
      const later = new Date(NOW.getTime() + 60_000);
      const again = await storage.system.pushDevices.save(
        device({ groups: ['needs_you'], locale: null }),
        later,
      );
      expect(again).toMatchObject({ id: first.id, groups: ['needs_you'], locale: null });
      expect(again.lastSeenAt).toEqual(later);
      // The same token on the other platform is another install.
      await storage.system.pushDevices.save(device({ platform: 'fcm' }), NOW);
      expect(await storage.system.pushDevices.list(OWNER)).toHaveLength(2);
    });

    test('an install signed in to another account starts anew there', async () => {
      const first = await storage.system.pushDevices.save(device(), NOW);
      const moved = await storage.system.pushDevices.save(device({ userId: OTHER }), NOW);
      expect(moved.id).not.toBe(first.id);
      expect(await storage.system.pushDevices.list(OWNER)).toEqual([]);
      expect(await storage.system.pushDevices.list(OTHER)).toEqual([moved]);
    });

    test('removed by its owner, or with the session that registered it', async () => {
      const one = await storage.system.pushDevices.save(device(), NOW);
      const two = await storage.system.pushDevices.save(device({ token: 'handle-2' }), NOW);
      await storage.system.pushDevices.save(
        device({ token: 'handle-3', sessionHash: 'session-2' }),
        NOW,
      );
      expect(await storage.system.pushDevices.remove(OTHER, one.id)).toBeNull();
      expect(await storage.system.pushDevices.remove(OWNER, one.id)).toEqual(one);
      expect(await storage.system.pushDevices.remove(OWNER, one.id)).toBeNull();
      expect(await storage.system.pushDevices.removeSession('session-1')).toEqual([two]);
      expect((await storage.system.pushDevices.list(OWNER)).map((d) => d.token)).toEqual([
        'handle-3',
      ]);
      await harness.deleteUser(OWNER);
      expect(await storage.system.pushDevices.list(OWNER)).toEqual([]);
    });
  });
}

/** Questions to an owner's device. */
export function deviceAsks(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('device asks', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const asked = async (overrides: Partial<NewDeviceAsk> = {}, at = NOW) => {
      const device = await storage.system.connections.save(
        account({ connector: 'device-location', subject: 'install:1', label: 'Phone' }),
      );
      return storage.system.deviceAsks.add(
        {
          ownerId: OWNER,
          connectionId: device.id,
          capability: 'location.read',
          question: { kind: 'location' },
          publicKey: 'public-key',
          holderId: OTHER,
          clientId: 'client-1',
          permissionId: null,
          expiresAt: new Date(at.getTime() + 7 * DAY),
          ...overrides,
        },
        at,
      );
    };

    test('keeps an ask until it expires, and only its first answer', async () => {
      const ask = await asked();
      expect(ask).toMatchObject({
        ownerId: OWNER,
        question: { kind: 'location' },
        answer: null,
        answeredAt: null,
        createdAt: NOW,
      });
      expect(await storage.system.deviceAsks.get(ask.id, NOW)).toEqual(ask);
      const device = { ownerId: OWNER, connectionId: ask.connectionId };
      expect(await storage.system.deviceAsks.open(device, NOW, 10)).toEqual([ask]);
      expect(await storage.system.deviceAsks.open({ ...device, ownerId: OTHER }, NOW, 10)).toEqual(
        [],
      );

      const later = new Date(NOW.getTime() + DAY);
      const key = { id: ask.id, ...device };
      expect(await storage.system.deviceAsks.answer({ ...key, ownerId: OTHER }, 'x', later)).toBe(
        false,
      );
      expect(await storage.system.deviceAsks.answer(key, 'sealed-1', later)).toBe(true);
      expect(await storage.system.deviceAsks.answer(key, 'sealed-2', later)).toBe(false);
      expect(await storage.system.deviceAsks.get(ask.id, later)).toMatchObject({
        answer: 'sealed-1',
        answeredAt: later,
      });
      expect(await storage.system.deviceAsks.open(device, later, 10)).toEqual([]);
      expect(await storage.system.deviceAsks.get(ask.id, ask.expiresAt)).toBeNull();
      expect(await storage.system.deviceAsks.answer(key, 'sealed-3', ask.expiresAt)).toBe(false);
    });

    test('lists the newest open asks first and deletes those of an ended permission', async () => {
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'location.read',
          terms: {},
          termsKey: 'k',
          purpose: 'See where you are now',
          requestedBy: null,
          requestExpiresAt: new Date(NOW.getTime() + DAY),
          askedUntil: null,
        },
        NOW,
      );
      const first = await asked({ permissionId: permission.id });
      const second = await asked({}, new Date(NOW.getTime() + 1000));
      const device = { ownerId: OWNER, connectionId: first.connectionId };
      const later = new Date(NOW.getTime() + 2000);
      expect((await storage.system.deviceAsks.open(device, later, 10)).map((a) => a.id)).toEqual([
        second.id,
        first.id,
      ]);
      expect(await storage.system.deviceAsks.open(device, later, 1)).toHaveLength(1);
      expect(await storage.system.deviceAsks.removePermission(permission.id)).toBe(1);
      expect(await storage.system.deviceAsks.get(first.id, later)).toBeNull();
      expect(await storage.system.deviceAsks.get(second.id, later)).not.toBeNull();
    });

    test('withdraws an ask only while it is unanswered', async () => {
      const open = await asked();
      const answered = await asked();
      await storage.system.deviceAsks.answer(
        { id: answered.id, ownerId: OWNER, connectionId: answered.connectionId },
        'sealed',
        NOW,
      );
      expect(await storage.system.deviceAsks.withdraw(open.id)).toBe(true);
      expect(await storage.system.deviceAsks.get(open.id, NOW)).toBeNull();
      expect(await storage.system.deviceAsks.withdraw(open.id)).toBe(false);
      expect(await storage.system.deviceAsks.withdraw(answered.id)).toBe(false);
      expect(await storage.system.deviceAsks.get(answered.id, NOW)).toMatchObject({
        answer: 'sealed',
      });
    });

    test('goes with its device', async () => {
      const ask = await asked();
      await storage.system.connections.remove(OWNER, ask.connectionId);
      expect(await storage.system.deviceAsks.get(ask.id, NOW)).toBeNull();
    });
  });
}

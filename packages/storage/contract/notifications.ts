import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf, type Id } from '../src/index.ts';
import type { NewNotification, NewPermissionRequest, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OWNER, OTHER, THIRD } from './harness.ts';

/** Notifications. */
export function notifications(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('notifications', () => {
    const MINUTE = 60_000;
    const note = (over: Partial<NewNotification> = {}): NewNotification => ({
      userId: OWNER,
      kind: 'request_received',
      subjectType: 'permission_request',
      subjectId: 'request-1',
      aboutId: OTHER,
      payload: { name: 'Other', template: 'calendar.read' },
      ...over,
    });
    const ask = (over: Partial<NewPermissionRequest> = {}) =>
      storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'calendar.events',
          terms: {},
          termsKey: 'k',
          purpose: 'Plan',
          requestedBy: null,
          requestExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
          askedUntil: null,
          ...over,
        },
        NOW,
      );

    test('each person is told each kind of news about a subject once', async () => {
      const first = await storage.system.notifications.record(note(), NOW);
      expect(first).toMatchObject({
        userId: OWNER,
        kind: 'request_received',
        subjectId: 'request-1',
        payload: { name: 'Other', template: 'calendar.read' },
        createdAt: NOW,
        resolvedAt: null,
        clearedAt: null,
        emailSentAt: null,
      });
      expect(await storage.system.notifications.record(note(), NOW)).toBeNull();
      // Another kind, or another person, about the same subject is news.
      expect(
        await storage.system.notifications.record(note({ kind: 'request_approved' }), NOW),
      ).not.toBeNull();
      expect(
        await storage.system.notifications.record(note({ userId: OTHER }), NOW),
      ).not.toBeNull();
      expect(await storage.system.notifications.open('request-1')).toHaveLength(3);
    });

    test('emailed once, retried after a failure, and counted for the throttle', async () => {
      const kinds = ['request_received'] as NewNotification['kind'][];
      const one = (await storage.system.notifications.record(note(), NOW))!;
      const two = (await storage.system.notifications.record(
        note({ subjectId: 'request-2' }),
        new Date(NOW.getTime() + 1),
      ))!;
      await storage.system.notifications.record(
        note({ subjectId: 'request-old' }),
        new Date(NOW.getTime() - 2 * 60 * MINUTE),
      );
      const since = new Date(NOW.getTime() - 60 * MINUTE);
      expect(
        (await storage.system.notifications.emailsDue(kinds, since, 10)).map((n) => n.id),
      ).toEqual([one.id, two.id]);
      expect(await storage.system.notifications.emailed(one.id, NOW)).toBe(true);
      expect(await storage.system.notifications.emailed(one.id, NOW)).toBe(false);
      expect((await storage.system.notifications.get(one.id))?.emailSentAt).toEqual(NOW);
      expect(
        (await storage.system.notifications.emailsDue(kinds, since, 10)).map((n) => n.id),
      ).toEqual([two.id]);
      const query = { userId: OWNER, kinds, since, aboutId: OTHER };
      expect(await storage.system.notifications.emailedSince(query)).toBe(1);
      expect(
        await storage.system.notifications.emailedSince({
          ...query,
          aboutId: idOf('user', 'someone'),
        }),
      ).toBe(0);
      await storage.system.notifications.unemailed(one.id);
      expect(await storage.system.notifications.emailedSince(query)).toBe(0);
      expect(await storage.system.notifications.emailed(one.id, NOW)).toBe(true);
      // A resolved one is not emailed any more.
      await storage.system.notifications.resolve(two.id, NOW);
      expect(await storage.system.notifications.emailsDue(kinds, since, 10)).toEqual([]);
    });

    test('resolved once, then no longer open or waiting', async () => {
      const one = (await storage.system.notifications.record(note(), NOW))!;
      const two = (await storage.system.notifications.record(
        note({ subjectId: 'request-2' }),
        new Date(NOW.getTime() + 1),
      ))!;
      await storage.system.notifications.record(
        note({ kind: 'request_approved', subjectId: 'request-3' }),
        NOW,
      );
      const kinds = ['request_received'] as NewNotification['kind'][];
      expect((await storage.system.notifications.waiting(kinds, 10)).map((n) => n.id)).toEqual([
        one.id,
        two.id,
      ]);
      // One person's, newest first.
      expect(
        (await storage.system.notifications.openFor(OWNER, kinds, 10)).map((n) => n.id),
      ).toEqual([two.id, one.id]);
      expect(await storage.system.notifications.openFor(OWNER, kinds, 1)).toHaveLength(1);
      expect(await storage.system.notifications.get(one.id)).toEqual(one);
      const later = new Date(NOW.getTime() + MINUTE);
      expect(await storage.system.notifications.resolve(one.id, later)).toMatchObject({
        resolvedAt: later,
      });
      expect(await storage.system.notifications.resolve(one.id, later)).toBeNull();
      expect(await storage.system.notifications.open('request-1')).toEqual([]);
      expect((await storage.system.notifications.waiting(kinds, 10)).map((n) => n.id)).toEqual([
        two.id,
      ]);
      expect(
        (await storage.system.notifications.openFor(OWNER, kinds, 10)).map((n) => n.id),
      ).toEqual([two.id]);
      await storage.system.notifications.cleared(one.id, later);
      await harness.deleteUser(OWNER);
      expect(await storage.system.notifications.waiting(kinds, 10)).toEqual([]);
    });

    test('counts recent ones of some kinds, and those about one person', async () => {
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * MINUTE);
      await storage.system.notifications.record(note({ subjectId: 'r-1' }), at(0));
      await storage.system.notifications.record(note({ subjectId: 'r-2', aboutId: THIRD }), at(1));
      await storage.system.notifications.record(
        note({ subjectId: 'r-3', kind: 'review_waiting', subjectType: 'execution' }),
        at(2),
      );
      await storage.system.notifications.record(
        note({ subjectId: 'r-4', kind: 'request_approved' }),
        at(3),
      );
      const now = (await storage.system.notifications.record(note({ subjectId: 'r-5' }), at(4)))!;
      const query = {
        userId: OWNER,
        kinds: ['request_received', 'review_waiting'] as const,
        aboutId: OTHER,
        exceptId: now.id,
      };
      expect(
        await storage.system.notifications.recent({
          ...query,
          kinds: [...query.kinds],
          since: at(-1),
        }),
      ).toEqual({ all: 3, about: 2 });
      expect(
        await storage.system.notifications.recent({
          ...query,
          kinds: [...query.kinds],
          since: at(0),
        }),
      ).toEqual({ all: 2, about: 1 });
    });

    test('the badge counts waiting requests and checks', async () => {
      expect(await storage.system.notifications.badge(OWNER, NOW)).toBe(0);
      const { permission } = await ask();
      await ask({ termsKey: 'k-2', requestExpiresAt: new Date(NOW.getTime() - MINUTE) });
      await ask({ ownerId: OTHER, holderId: OWNER, termsKey: 'k-3' });
      expect(await storage.system.notifications.badge(OWNER, NOW)).toBe(1);
      const hold = (permissionId: Id<'permission'>, key: string) =>
        storage.system.actions.hold(
          {
            permissionId,
            ownerId: OWNER,
            holderId: OTHER,
            capability: 'mail.send',
            key,
            sealed: 'sealed-input',
            requestedBy: null,
            reviewExpiresAt: new Date(NOW.getTime() + MINUTE),
          },
          NOW,
        );
      // A first write waits with its request, which is counted already.
      await hold(permission.id, 'write-0');
      expect(await storage.system.notifications.badge(OWNER, NOW)).toBe(1);
      const { permission: live } = await ask({ termsKey: 'k-4' });
      await storage.system.permissions.approve(
        live.id,
        OWNER,
        { once: false, validUntil: null, connectionIds: [idOf('connection', 'c-1')] },
        NOW,
      );
      await storage.system.actions.hold(
        {
          permissionId: live.id,
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.send',
          key: 'write-1',
          sealed: 'sealed-input',
          requestedBy: null,
          reviewExpiresAt: new Date(NOW.getTime() + MINUTE),
        },
        NOW,
      );
      expect(await storage.system.notifications.badge(OWNER, NOW)).toBe(2);
      expect(
        await storage.system.notifications.badge(OWNER, new Date(NOW.getTime() + 2 * MINUTE)),
      ).toBe(1);
      expect(await storage.system.notifications.badge(OTHER, NOW)).toBe(1);
    });
  });
}

/** Sends to phones. */
export function pushDeliveries(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('push deliveries', () => {
    const MINUTE = 60_000;
    const setup = async () => {
      const device = await storage.system.pushDevices.save(
        {
          userId: OWNER,
          platform: 'apns',
          appId: 'ai.embassys.app',
          environment: 'production',
          token: 'handle-1',
          publicKey: 'public',
          authSecret: 'secret',
          groups: ['needs_you'],
          locale: null,
          sessionHash: 'session-1',
          installId: null,
        },
        NOW,
      );
      const notification = (await storage.system.notifications.record(
        {
          userId: OWNER,
          kind: 'request_received',
          subjectType: 'permission_request',
          subjectId: 'request-1',
          aboutId: OTHER,
          payload: {},
        },
        NOW,
      ))!;
      return { device, notification };
    };

    test('a send is taken by one sender at a time, until its lease ends', async () => {
      const { device, notification } = await setup();
      const [show] = await storage.system.pushDeliveries.queue(
        [{ notificationId: notification.id, deviceId: device.id, action: 'show' }],
        NOW,
      );
      expect(show).toMatchObject({
        action: 'show',
        attempts: 0,
        nextAttemptAt: NOW,
        finishedAt: null,
      });
      const lease = new Date(NOW.getTime() + MINUTE / 2);
      const [taken] = await storage.system.pushDeliveries.claim(NOW, lease, 10);
      expect(taken).toMatchObject({ id: show!.id, attempts: 1, nextAttemptAt: lease });
      expect(await storage.system.pushDeliveries.claim(NOW, lease, 10)).toEqual([]);
      // After the lease another sender may take it over.
      expect(
        await storage.system.pushDeliveries.claim(lease, new Date(lease.getTime() + 1), 10),
      ).toHaveLength(1);
      const retry = new Date(NOW.getTime() + 5 * MINUTE);
      await storage.system.pushDeliveries.retry(show!.id, retry, 'retry:503:-');
      expect(await storage.system.pushDeliveries.claim(lease, lease, 10, [show!.id])).toEqual([]);
      expect(await storage.system.pushDeliveries.claim(retry, retry, 10, [show!.id])).toHaveLength(
        1,
      );
      await storage.system.pushDeliveries.finish(show!.id, 'delivered', retry);
      expect(await storage.system.pushDeliveries.claim(retry, retry, 10)).toEqual([]);
      expect(await storage.system.pushDeliveries.shown(notification.id)).toEqual([device.id]);
    });

    test('the next due time is the earliest send to try again or request to lapse', async () => {
      expect(await storage.system.cleanup.nextDue()).toBeNull();
      const { device, notification } = await setup();
      const [show] = await storage.system.pushDeliveries.queue(
        [{ notificationId: notification.id, deviceId: device.id, action: 'show' }],
        NOW,
      );
      expect(await storage.system.cleanup.nextDue()).toEqual(NOW);
      await storage.system.pushDeliveries.retry(
        show!.id,
        new Date(NOW.getTime() + 5 * MINUTE),
        'x',
      );
      expect(await storage.system.cleanup.nextDue()).toEqual(new Date(NOW.getTime() + 5 * MINUTE));
      const lapses = new Date(NOW.getTime() + 3 * MINUTE);
      await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'calendar.events',
          terms: {},
          termsKey: 'k',
          purpose: 'Plan',
          requestedBy: null,
          requestExpiresAt: lapses,
          askedUntil: null,
        },
        NOW,
      );
      expect(await storage.system.cleanup.nextDue()).toEqual(lapses);
      await storage.system.pushDeliveries.finish(show!.id, 'delivered', NOW);
      expect(await storage.system.cleanup.nextDue()).toEqual(lapses);
    });

    test('shows not yet tried are dropped, and go with their device', async () => {
      const { device, notification } = await setup();
      await storage.system.pushDeliveries.queue(
        [
          { notificationId: notification.id, deviceId: device.id, action: 'show' },
          { notificationId: notification.id, deviceId: device.id, action: 'clear' },
        ],
        NOW,
      );
      await storage.system.pushDeliveries.drop(notification.id, 'resolved', NOW);
      const left = await storage.system.pushDeliveries.claim(NOW, NOW, 10);
      expect(left.map((d) => d.action)).toEqual(['clear']);
      expect(await storage.system.pushDeliveries.shown(notification.id)).toEqual([]);
      await storage.system.pushDeliveries.queue(
        [{ notificationId: notification.id, deviceId: device.id, action: 'show' }],
        NOW,
      );
      await storage.system.pushDevices.remove(OWNER, device.id);
      expect(await storage.system.pushDeliveries.claim(NOW, NOW, 10)).toEqual([]);
    });
  });
}

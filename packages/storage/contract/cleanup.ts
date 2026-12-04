import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { NewNotification, Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER } from './harness.ts';

/** Sweeping what expired. */
export function cleanup(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('sweeping', () => {
    const MINUTE = 60_000;
    const LATER = new Date(NOW.getTime() + 2 * 24 * 60 * MINUTE);
    const nothing = {
      connectionAttempts: 0,
      invites: 0,
      nonces: 0,
      reservedUsernames: 0,
      rateLimits: 0,
      requests: 0,
      actions: 0,
      executions: 0,
      deviceAsks: 0,
      notifications: 0,
      pushDeliveries: 0,
      mcpSubscriptions: 0,
      mcpDeliveries: 0,
      questions: 0,
      sessions: 0,
      verifications: 0,
      accessTokens: 0,
      refreshTokens: 0,
      clientAssertions: 0,
      assistants: 0,
      accountCopies: 0,
      agentKeys: 0,
      uploads: 0,
    };

    test('removes an assistant nobody let in a day after it was stored', async () => {
      const DAY = 24 * 60 * MINUTE;
      await harness.addClient('https://unused.example/client.json', 'Unused', NOW);
      await harness.addClient('https://allowed.example/client.json', 'Allowed', NOW);
      await harness.addClient(
        'https://recent.example/client.json',
        'Recent',
        new Date(NOW.getTime() + DAY),
      );
      await storage.accounts.addConsent(OWNER, 'https://allowed.example/client.json', NOW);
      expect(await storage.system.cleanup.sweep(new Date(NOW.getTime() + DAY / 2), 10)).toEqual(
        nothing,
      );
      expect(
        await storage.system.cleanup.sweep(new Date(NOW.getTime() + DAY + MINUTE), 10),
      ).toEqual({ ...nothing, assistants: 1 });
      expect(await storage.accounts.clientName('https://unused.example/client.json')).toBeNull();
      expect(await storage.accounts.clientName('https://allowed.example/client.json')).toBe(
        'Allowed',
      );
      expect(await storage.accounts.clientName('https://recent.example/client.json')).toBe(
        'Recent',
      );
    });

    test('removes the keys a permission gave once it ended, and keys no token carries', async () => {
      const DAY = 24 * 60 * MINUTE;
      harness.setNow(NOW);
      const gmail = await storage.system.connections.save(account());
      const claude = await storage.system.agentKeys.add({
        userId: OTHER,
        clientId: 'claude',
        publicKey: 'agent-pub',
      });
      const own = await storage.system.agentKeys.add({
        userId: OWNER,
        clientId: 'claude',
        publicKey: 'own-pub',
      });
      const given = async (termsKey: string, validUntil: Date | null) => {
        const { permission } = await storage.system.permissions.request(
          {
            ownerId: OWNER,
            holderId: OTHER,
            capability: 'mail.read',
            terms: {},
            termsKey,
            purpose: 'Read email',
            requestedBy: 'claude',
            requestExpiresAt: new Date(NOW.getTime() + DAY),
            askedUntil: null,
          },
          NOW,
        );
        await storage.system.permissions.approve(
          permission.id,
          OWNER,
          { once: false, validUntil, connectionIds: [gmail.id] },
          NOW,
        );
        await storage.system.keys.addApproval(
          { permissionId: permission.id, statement: 's', signature: termsKey, signedAt: NOW },
          [
            {
              connectionId: gmail.id,
              agentKeyId: claude.id,
              permissionId: permission.id,
              sealed: 'b',
            },
          ],
          [{ permissionId: permission.id, connectionId: gmail.id, holderId: OTHER, sealed: 'h' }],
        );
        return permission.id;
      };
      await given('short', new Date(NOW.getTime() + DAY));
      const lasting = await given('lasting', null);
      await storage.system.keys.addCopies([
        { connectionId: gmail.id, agentKeyId: own.id, permissionId: null, sealed: 'own' },
      ]);

      expect(await storage.system.cleanup.sweep(NOW, 10)).toEqual(nothing);
      const later = new Date(NOW.getTime() + 2 * DAY);
      // The one that ran out loses its Row B and Row H; the other keeps them.
      expect(await storage.system.cleanup.sweep(later, 10)).toEqual({
        ...nothing,
        accountCopies: 2,
      });
      expect(await storage.system.keys.copies(gmail.id, claude.id)).toEqual([
        { connectionId: gmail.id, agentKeyId: claude.id, permissionId: lasting, sealed: 'b' },
      ]);
      expect((await storage.system.keys.heldKeys(OTHER)).map((h) => h.permissionId)).toEqual([
        lasting,
      ]);

      // A key unused past the longest refresh token goes, with its copies.
      await storage.system.agentKeys.used(own.id, new Date(NOW.getTime() + 10 * DAY));
      expect(
        await storage.system.cleanup.sweep(new Date(NOW.getTime() + 31 * DAY - MINUTE), 10),
      ).toEqual(nothing);
      expect(
        await storage.system.cleanup.sweep(new Date(NOW.getTime() + 31 * DAY + MINUTE), 10),
      ).toEqual({ ...nothing, agentKeys: 1 });
      expect(await storage.system.agentKeys.get(claude.id)).toBeNull();
      expect(await storage.system.keys.copies(gmail.id, claude.id)).toEqual([]);
      expect(await storage.system.agentKeys.get(own.id)).not.toBeNull();
      expect(await storage.system.keys.copies(gmail.id, own.id)).toHaveLength(1);
    });

    test('keeps notifications 90 days, and a cleared reconnect one day', async () => {
      const DAY = 24 * 60 * MINUTE;
      const record = (kind: NewNotification['kind'], subjectId: string, at: Date) =>
        storage.system.notifications.record(
          { userId: OWNER, kind, subjectType: 'x', subjectId, aboutId: null, payload: {} },
          at,
        );
      await record('request_received', 'old', new Date(NOW.getTime() - 91 * DAY));
      const reconnect = (await record('connection_needs_reauth', 'account', NOW))!;
      const device = await storage.system.pushDevices.save(
        {
          userId: OWNER,
          platform: 'fcm',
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
      const [send] = await storage.system.pushDeliveries.queue(
        [{ notificationId: reconnect.id, deviceId: device.id, action: 'show' }],
        NOW,
      );
      await storage.system.pushDeliveries.finish(send!.id, 'delivered', NOW);
      expect(await storage.system.cleanup.sweep(NOW, 10)).toEqual({ ...nothing, notifications: 1 });
      await storage.system.notifications.resolve(reconnect.id, NOW);
      await storage.system.notifications.cleared(reconnect.id, NOW);
      expect(await storage.system.cleanup.sweep(new Date(NOW.getTime() + DAY / 2), 10)).toEqual(
        nothing,
      );
      expect(await storage.system.cleanup.sweep(new Date(NOW.getTime() + 2 * DAY), 10)).toEqual({
        ...nothing,
        notifications: 1,
      });
      // Losing the same account's sign-in again is news again.
      expect(await record('connection_needs_reauth', 'account', NOW)).not.toBeNull();
    });

    test('clears what expired a batch at a time and leaves the rest', async () => {
      harness.setNow(NOW);
      const attempt = (state: string, expiresAt: Date) =>
        storage.system.connections.addAttempt(
          {
            state,
            ownerId: OWNER,
            connector: 'google',
            codeVerifier: 'v',
            kind: null,
            returnTo: null,
            expiresAt,
          },
          NOW,
        );
      for (const state of ['a-1', 'a-2', 'a-3'])
        await attempt(state, new Date(NOW.getTime() + MINUTE));
      await attempt('a-live', new Date(LATER.getTime() + MINUTE));
      for (const email of ['x@example.com', 'y@example.com'])
        await storage.system.invites.add(
          {
            email,
            role: 'member',
            tokenHash: `hash-${email}`,
            invitedBy: OWNER,
            expiresAt: new Date(NOW.getTime() + MINUTE),
          },
          NOW,
        );
      await storage.system.nonces.remember('key-1', 'n-1', 60);
      await storage.system.reservedUsernames.reserve('ada', new Date(NOW.getTime() + MINUTE));
      await storage.system.rateLimits.hit('sign-in:1', 60, NOW);
      // A week's window has not ended, so its row stays.
      await storage.system.rateLimits.hit('week:1', 7 * 24 * 60 * 60, NOW);
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.send',
          terms: {},
          termsKey: 'k',
          purpose: 'Send email',
          requestedBy: null,
          requestExpiresAt: new Date(NOW.getTime() + MINUTE),
          askedUntil: null,
        },
        NOW,
      );
      const { action } = await storage.system.actions.hold(
        {
          permissionId: permission.id,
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

      const read = {
        ownerId: OWNER,
        holderId: OTHER,
        clientId: 'client-1',
        capability: 'mail.read',
        fingerprint: 'f-1',
        parentId: null,
        recordIndex: null,
        kept: { input: {}, parts: [], skipped: [], order: [] },
        expiresAt: new Date(NOW.getTime() + MINUTE),
      };
      const { execution: followed } = await storage.system.executions.create(
        { ...read, permissionId: permission.id },
        NOW,
      );
      const { execution: own } = await storage.system.executions.create(
        { ...read, holderId: OWNER, permissionId: null },
        NOW,
      );

      const device = await storage.system.connections.save(
        account({ connector: 'device-location', subject: 'install:1', label: 'Phone' }),
      );
      await storage.system.deviceAsks.add(
        {
          ownerId: OWNER,
          connectionId: device.id,
          capability: 'location.read',
          question: {},
          publicKey: 'public-key',
          holderId: OTHER,
          clientId: 'client-1',
          permissionId: null,
          expiresAt: new Date(NOW.getTime() + MINUTE),
        },
        NOW,
      );

      expect(await storage.system.cleanup.sweep(NOW, 2)).toEqual(nothing);
      expect(await storage.system.cleanup.sweep(LATER, 2)).toEqual({
        ...nothing,
        deviceAsks: 1,
        connectionAttempts: 2,
        invites: 2,
        nonces: 1,
        reservedUsernames: 1,
        rateLimits: 1,
        requests: 1,
        actions: 1,
        executions: 2,
      });
      expect(await storage.system.cleanup.sweep(LATER, 2)).toEqual({
        ...nothing,
        connectionAttempts: 1,
      });
      expect(await storage.system.cleanup.sweep(LATER, 2)).toEqual(nothing);

      const key = { ownerId: OWNER, connector: 'google' };
      expect(
        await storage.system.connections.takeAttempt({ ...key, state: 'a-live' }),
      ).not.toBeNull();
      expect(await storage.system.permissions.get(permission.id)).toMatchObject({
        status: 'expired',
      });
      expect(await storage.system.actions.get(action.id)).toMatchObject({ status: 'expired' });
      expect(await storage.system.actions.input(action.id)).toBeNull();
      expect(await storage.system.rateLimits.hit('sign-in:1', 60, LATER)).toBe(1);
      expect(await storage.system.rateLimits.count('week:1', 7 * 24 * 60 * 60, LATER)).toBe(1);
      // A followed read stays, without its IDs, so a follow can say it expired.
      expect(await storage.system.executions.get(followed.id)).toMatchObject({ kept: null });
      expect(await storage.system.executions.get(own.id)).toBeNull();
    });
  });
}

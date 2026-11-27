import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, OWNER, OTHER, nothing } from './harness.ts';

/** Assistants a person disconnected. */
export function assistantCredentials(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('assistant credentials', () => {
    const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

    test('disconnecting keeps the first time, and allowing again sets the cutoff to it', async () => {
      expect(await storage.system.assistantCredentials.get(OWNER, 'claude')).toBeNull();
      expect(await storage.system.assistantCredentials.allow(OWNER, 'claude')).toBe(false);
      await storage.system.assistantCredentials.revoke(OWNER, 'claude', at(10));
      await storage.system.assistantCredentials.revoke(OWNER, 'claude', at(20));
      expect(await storage.system.assistantCredentials.get(OWNER, 'claude')).toEqual({
        userId: OWNER,
        clientId: 'claude',
        revokedAt: at(10),
        authorizedAfter: null,
      });
      expect(await storage.system.assistantCredentials.allow(OWNER, 'claude')).toBe(true);
      expect(await storage.system.assistantCredentials.allow(OWNER, 'claude')).toBe(false);
      expect(await storage.system.assistantCredentials.get(OWNER, 'claude')).toMatchObject({
        revokedAt: null,
        authorizedAfter: at(10),
      });
    });

    test('a later disconnect moves the cutoff on, never back', async () => {
      await storage.system.assistantCredentials.revoke(OWNER, 'claude', at(30));
      await storage.system.assistantCredentials.allow(OWNER, 'claude');
      await storage.system.assistantCredentials.revoke(OWNER, 'claude', at(60));
      expect(await storage.system.assistantCredentials.get(OWNER, 'claude')).toMatchObject({
        revokedAt: at(60),
        authorizedAfter: at(30),
      });
      await storage.system.assistantCredentials.allow(OWNER, 'claude');
      expect(await storage.system.assistantCredentials.get(OWNER, 'claude')).toMatchObject({
        revokedAt: null,
        authorizedAfter: at(60),
      });
    });

    test('a cutoff refuses earlier tokens without disconnecting, and never moves back (D227)', async () => {
      const store = storage.system.assistantCredentials;
      await store.cutOff(OWNER, 'cut', at(40));
      expect(await store.get(OWNER, 'cut')).toEqual({
        userId: OWNER,
        clientId: 'cut',
        revokedAt: null,
        authorizedAfter: at(40),
      });
      await store.cutOff(OWNER, 'cut', at(20));
      expect(await store.get(OWNER, 'cut')).toMatchObject({ authorizedAfter: at(40) });
      await store.cutOff(OWNER, 'cut', at(50));
      expect(await store.get(OWNER, 'cut')).toMatchObject({ authorizedAfter: at(50) });
      // Nothing to allow again: it was never disconnected.
      expect(await store.allow(OWNER, 'cut')).toBe(false);
      // A disconnected one stays disconnected; allowed again, the later cutoff holds.
      await store.revoke(OWNER, 'cut-off-later', at(10));
      await store.cutOff(OWNER, 'cut-off-later', at(70));
      expect(await store.get(OWNER, 'cut-off-later')).toMatchObject({
        revokedAt: at(10),
        authorizedAfter: at(70),
      });
      expect(await store.allow(OWNER, 'cut-off-later')).toBe(true);
      expect(await store.get(OWNER, 'cut-off-later')).toMatchObject({
        revokedAt: null,
        authorizedAfter: at(70),
      });
      expect(await store.get(OTHER, 'cut')).toBeNull();
    });

    test('are listed per person, and go with the account', async () => {
      await storage.system.assistantCredentials.revoke(OWNER, 'claude', at(1));
      await storage.system.assistantCredentials.revoke(OWNER, 'chatgpt', at(2));
      await storage.system.assistantCredentials.revoke(OTHER, 'claude', at(3));
      const listed = await storage.system.assistantCredentials.list(OWNER);
      expect(listed.map((c) => c.clientId).sort()).toEqual(['chatgpt', 'claude']);
      await harness.deleteUser(OTHER);
      expect(await storage.system.assistantCredentials.list(OTHER)).toEqual([]);
    });
  });
}

/** Assistants' key pairs, their public halves only (D198). */
export function agentKeys(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('agent keys', () => {
    test('are kept per sign-in, listed newest first, and note when last carried', async () => {
      const first = await storage.system.agentKeys.add({
        userId: OWNER,
        clientId: 'claude',
        publicKey: 'pub-1',
      });
      expect(first).toEqual({
        id: expect.any(String),
        userId: OWNER,
        clientId: 'claude',
        publicKey: 'pub-1',
        createdAt: expect.any(Date),
        usedAt: first.createdAt,
      });
      const second = await storage.system.agentKeys.add({
        userId: OWNER,
        clientId: 'claude',
        publicKey: 'pub-2',
      });
      await storage.system.agentKeys.add({
        userId: OWNER,
        clientId: 'chatgpt',
        publicKey: 'pub-3',
      });
      expect(second.id).not.toBe(first.id);
      expect(
        (await storage.system.agentKeys.list(OWNER, 'claude')).map((key) => key.publicKey),
      ).toEqual(['pub-2', 'pub-1']);
      expect(await storage.system.agentKeys.list(OWNER)).toHaveLength(3);
      expect(await storage.system.agentKeys.list(OTHER)).toEqual([]);

      const later = new Date(NOW.getTime() + 60_000);
      await storage.system.agentKeys.used(first.id, later);
      expect(await storage.system.agentKeys.get(first.id)).toMatchObject({
        createdAt: first.createdAt,
        usedAt: later,
      });
      expect(await storage.system.agentKeys.get(nothing('agentKey'))).toBeNull();
    });

    test('go with the account', async () => {
      const key = await storage.system.agentKeys.add({
        userId: OTHER,
        clientId: 'claude',
        publicKey: 'pub-4',
      });
      await harness.deleteUser(OTHER);
      expect(await storage.system.agentKeys.get(key.id)).toBeNull();
    });
  });
}

/** Assistants of people on other servers. */
export function remoteAssistants(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('remote assistants', () => {
    test('one stand-in per assistant of a remote person, with its latest name', async () => {
      const first = await storage.system.remoteAssistants.ensure(OWNER, 'client-1', 'Claude');
      const again = await storage.system.remoteAssistants.ensure(
        OWNER,
        'client-1',
        'Claude Desktop',
      );
      expect(again.id).toBe(first.id);
      expect(again).toMatchObject({
        userId: OWNER,
        remoteId: 'client-1',
        name: 'Claude Desktop',
      });
      const other = await storage.system.remoteAssistants.ensure(OTHER, 'client-1', 'ChatGPT');
      expect(other.id).not.toBe(first.id);
      expect(await storage.system.remoteAssistants.get(first.id)).toMatchObject({
        name: 'Claude Desktop',
      });
      expect(await storage.system.remoteAssistants.get(nothing('remoteAssistant'))).toBeNull();
    });

    test('are made at the storage’s clock', async () => {
      harness.setNow(NOW);
      expect(
        await storage.system.remoteAssistants.ensure(OWNER, 'client-1', 'Claude'),
      ).toMatchObject({
        createdAt: NOW,
      });
    });

    test('go with the stand-in account', async () => {
      const made = await storage.system.remoteAssistants.ensure(OTHER, 'client-1', 'ChatGPT');
      await harness.deleteUser(OTHER);
      expect(await storage.system.remoteAssistants.get(made.id)).toBeNull();
    });
  });
}

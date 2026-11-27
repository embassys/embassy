import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, account, NOW, OWNER, OTHER, nothing } from './harness.ts';

/** A person's root and devices (D198). */
export function keys(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  const device = (
    credentialId: string,
    name = 'Phone',
    kind: 'passkey' | 'app' = 'passkey',
    userId = OWNER,
  ) => ({
    userId,
    kind,
    credentialId,
    name,
    publicKey: `pub-${name}`,
    vouch: `vouch-${name}`,
    rootCopy: `row-d-${name}`,
  });

  const root = (n: string) => ({ vouchPublicKey: `vouch-${n}`, lockPublicKey: `lock-${n}` });

  describe('keys', () => {
    test('a root is set once a device holds it; until then it may be set again', async () => {
      const keys = storage.system.keys;
      expect(await keys.root(OWNER)).toBeNull();
      expect(await keys.setRoot(OWNER, root('1'))).toBe(true);
      expect(await keys.setRoot(OWNER, root('2'))).toBe(true);
      expect(await keys.root(OWNER)).toMatchObject({
        userId: OWNER,
        vouchPublicKey: 'vouch-2',
        lockPublicKey: 'lock-2',
        lockedAt: null,
      });
      const credential = await harness.addPasskey(OWNER);
      expect(await keys.addDevice(device(credential))).not.toBeNull();
      expect(await keys.setRoot(OWNER, root('3'))).toBe(false);
      expect((await keys.root(OWNER))?.vouchPublicKey).toBe('vouch-2');
    });

    test('a device is one of the person’s own passkeys, once; its root copy is read apart', async () => {
      const keys = storage.system.keys;
      const credential = await harness.addPasskey(OWNER);
      const theirs = await harness.addPasskey(OTHER);
      expect(await keys.hasPasskey(OWNER, credential)).toBe(true);
      expect(await keys.hasPasskey(OWNER, theirs)).toBe(false);
      expect(await keys.addDevice(device(theirs))).toBeNull();
      expect(await keys.addDevice(device('no-such-credential'))).toBeNull();

      const added = await keys.addDevice(device(credential, 'Laptop'));
      expect(added).toEqual({
        id: expect.any(String),
        userId: OWNER,
        kind: 'passkey',
        credentialId: credential,
        name: 'Laptop',
        publicKey: 'pub-Laptop',
        vouch: 'vouch-Laptop',
        createdAt: expect.any(Date),
        usedAt: added!.createdAt,
      });
      expect(JSON.stringify(added)).not.toContain('row-d');
      expect(await keys.addDevice(device(credential, 'Again'))).toBeNull();
      expect(await keys.rootCopy(added!.id)).toBe('row-d-Laptop');
      expect(await keys.rootCopy(nothing('deviceKey'))).toBeNull();
      expect((await keys.devices(OWNER)).map((d) => d.name)).toContain('Laptop');
      expect(await keys.devices(OTHER)).toEqual([]);

      const later = new Date(NOW.getTime() + 60_000);
      await keys.used(added!.id, later);
      expect((await keys.device(added!.id))?.usedAt).toEqual(later);
    });

    test('an app’s key is a device with no passkey, once per person (D223)', async () => {
      const keys = storage.system.keys;
      const until = new Date(NOW.getTime() + 600_000);
      const ask = {
        userId: OWNER,
        kind: 'app' as const,
        credentialId: 'app-key-1',
        name: 'iPhone',
      };
      expect(await keys.setJoin({ ...ask, publicKey: 'pub-iPhone', expiresAt: until })).toBe(true);
      expect(await keys.join(OWNER, NOW)).toMatchObject({ kind: 'app', credentialId: 'app-key-1' });

      const phone = await keys.addDevice(device('app-key-1', 'iPhone', 'app'));
      expect(phone).toMatchObject({ kind: 'app', credentialId: 'app-key-1', name: 'iPhone' });
      // Becoming a device ends its ask.
      expect(await keys.join(OWNER, NOW)).toBeNull();
      expect(await keys.rootCopy(phone!.id)).toBe('row-d-iPhone');
      expect(await keys.addDevice(device('app-key-1', 'Again', 'app'))).toBeNull();
      // Another person's app may use the same ID.
      expect(await keys.addDevice(device('app-key-1', 'Theirs', 'app', OTHER))).not.toBeNull();
      // A passkey's credential stays a passkey's: an app cannot take it.
      const credential = await harness.addPasskey(OWNER);
      expect(await keys.addDevice(device(credential, 'Laptop'))).not.toBeNull();
      expect(await keys.addDevice(device(credential, 'Copy', 'app'))).toBeNull();
      expect((await keys.devices(OWNER)).map((d) => [d.name, d.kind])).toEqual([
        ['iPhone', 'app'],
        ['Laptop', 'passkey'],
      ]);
      expect(await keys.removeDevice(OWNER, phone!.id)).toBe(true);
    });

    test('a passkey asks to join until it is a device, it expires, or another replaces it (D206)', async () => {
      const keys = storage.system.keys;
      const until = new Date(NOW.getTime() + 600_000);
      const join = (credentialId: string, name: string) => ({
        userId: OWNER,
        kind: 'passkey' as const,
        credentialId,
        name,
        publicKey: `pub-${name}`,
        expiresAt: until,
      });
      const theirs = await harness.addPasskey(OTHER);
      expect(await keys.setJoin(join(theirs, 'Not mine'))).toBe(false);
      expect(await keys.setJoin(join('no-such-credential', 'None'))).toBe(false);
      expect(await keys.join(OWNER, NOW)).toBeNull();

      const first = await harness.addPasskey(OWNER);
      expect(await keys.setJoin(join(first, 'Tablet'))).toBe(true);
      expect(await keys.join(OWNER, NOW)).toEqual({
        userId: OWNER,
        kind: 'passkey',
        credentialId: first,
        name: 'Tablet',
        publicKey: 'pub-Tablet',
        createdAt: expect.any(Date),
        expiresAt: until,
      });
      expect(await keys.join(OTHER, NOW)).toBeNull();
      expect(await keys.join(OWNER, new Date(until.getTime() + 1))).toBeNull();

      const second = await harness.addPasskey(OWNER);
      expect(await keys.setJoin(join(second, 'Laptop'))).toBe(true);
      expect((await keys.join(OWNER, NOW))?.credentialId).toBe(second);
      // Another passkey becoming a device leaves it; this one does not.
      await keys.addDevice(device(first, 'Tablet'));
      expect((await keys.join(OWNER, NOW))?.name).toBe('Laptop');
      await keys.addDevice(device(second, 'Laptop'));
      expect(await keys.join(OWNER, NOW)).toBeNull();

      const third = await harness.addPasskey(OWNER);
      await keys.setJoin(join(third, 'Phone'));
      await keys.removeJoin(OWNER);
      expect(await keys.join(OWNER, NOW)).toBeNull();
      await keys.setJoin(join(third, 'Phone'));
      await harness.removePasskey(third);
      expect(await keys.join(OWNER, NOW)).toBeNull();
    });

    test('an agent sign-in asks a phone once, until answered, replaced or expired (D231)', async () => {
      const keys = storage.system.keys;
      const until = new Date(NOW.getTime() + 300_000);
      expect(await keys.signInAsk(OWNER, NOW)).toBeNull();
      await keys.setSignInAsk({
        userId: OWNER,
        clientName: 'Claude',
        publicKey: 'one',
        expiresAt: until,
      });
      expect(await keys.signInAsk(OWNER, NOW)).toEqual({
        userId: OWNER,
        clientName: 'Claude',
        publicKey: 'one',
        answer: null,
        createdAt: expect.any(Date),
        expiresAt: until,
      });
      expect(await keys.signInAsk(OTHER, NOW)).toBeNull();
      // Only the ask with that one-time key, and only once.
      expect(await keys.answerSignInAsk(OWNER, 'other', 'sealed', NOW)).toBe(false);
      expect(await keys.answerSignInAsk(OTHER, 'one', 'sealed', NOW)).toBe(false);
      expect(await keys.answerSignInAsk(OWNER, 'one', 'sealed', NOW)).toBe(true);
      expect(await keys.answerSignInAsk(OWNER, 'one', 'again', NOW)).toBe(false);
      expect((await keys.signInAsk(OWNER, NOW))?.answer).toBe('sealed');
      // A new ask replaces it, unanswered.
      await keys.setSignInAsk({
        userId: OWNER,
        clientName: 'ChatGPT',
        publicKey: 'two',
        expiresAt: until,
      });
      expect(await keys.signInAsk(OWNER, NOW)).toMatchObject({
        clientName: 'ChatGPT',
        answer: null,
      });
      expect(await keys.answerSignInAsk(OWNER, 'one', 'late', NOW)).toBe(false);
      // Expired asks are neither read nor answered.
      const after = new Date(until.getTime() + 1);
      expect(await keys.signInAsk(OWNER, after)).toBeNull();
      expect(await keys.answerSignInAsk(OWNER, 'two', 'late', after)).toBe(false);
      await keys.removeSignInAsk(OWNER);
      expect(await keys.signInAsk(OWNER, NOW)).toBeNull();
    });

    test('a new root replaces the old one and everything locked to it in one write (D207)', async () => {
      const keys = storage.system.keys;
      const rotation = {
        root: root('new'),
        devices: [],
        accountKeys: [],
        held: [],
      };
      expect(await keys.rotateRoot(OWNER, rotation)).toBe(false);
      await keys.setRoot(OWNER, root('old'));
      await keys.setLocked(OWNER, NOW);
      const phone = await keys.addDevice(device(await harness.addPasskey(OWNER), 'Phone'));
      const laptop = await keys.addDevice(device(await harness.addPasskey(OWNER), 'Laptop'));
      const gmail = await storage.system.connections.save(account());
      await keys.lockAccount({
        connectionId: gmail.id,
        accountKey: 'row-k-old',
        copies: [],
        tokens: { accessToken: 'locked', refreshToken: null },
      });
      // An account someone else gave the owner, locked to the old root (Row H).
      const theirs = await storage.system.connections.save(
        account({ ownerId: OTHER, subject: 'g-other' }),
      );
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OTHER,
          holderId: OWNER,
          capability: 'mail.read',
          terms: {},
          termsKey: 'rotated',
          purpose: 'Read email',
          requestedBy: 'claude',
          requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
          askedUntil: null,
        },
        NOW,
      );
      const held = (sealed: string) => ({
        permissionId: permission.id,
        connectionId: theirs.id,
        holderId: OWNER,
        sealed,
      });
      await keys.addApproval(
        { permissionId: permission.id, statement: 's', signature: 'sig', signedAt: NOW },
        [],
        [held('row-h-old')],
      );
      await keys.setJoin({
        userId: OWNER,
        kind: 'passkey',
        credentialId: await harness.addPasskey(OWNER),
        name: 'Tablet',
        publicKey: 'pub-Tablet',
        expiresAt: new Date(NOW.getTime() + 600_000),
      });

      expect(
        await keys.rotateRoot(OWNER, {
          root: root('new'),
          devices: [
            { id: phone!.id, vouch: 'vouch-new-phone', rootCopy: 'row-d-new-phone' },
            { id: laptop!.id, vouch: 'vouch-new-laptop', rootCopy: 'row-d-new-laptop' },
          ],
          accountKeys: [{ connectionId: gmail.id, sealed: 'row-k-new' }],
          held: [held('row-h-new')],
        }),
      ).toBe(true);
      expect(await keys.root(OWNER)).toMatchObject({
        vouchPublicKey: 'vouch-new',
        lockPublicKey: 'lock-new',
        lockedAt: NOW,
      });
      expect((await keys.devices(OWNER)).map((d) => d.vouch)).toEqual([
        'vouch-new-phone',
        'vouch-new-laptop',
      ]);
      expect(await keys.rootCopy(phone!.id)).toBe('row-d-new-phone');
      expect(await keys.accountKeys(OWNER)).toEqual([
        { connectionId: gmail.id, sealed: 'row-k-new' },
      ]);
      expect(await keys.heldKeys(OWNER)).toEqual([held('row-h-new')]);
      expect(await keys.join(OWNER, NOW)).toBeNull();
      // Another person's rows are not touched.
      expect(await keys.root(OTHER)).toBeNull();
    });

    test('a device goes when it is removed, with its passkey, or with the person', async () => {
      const keys = storage.system.keys;
      const first = await keys.addDevice(device(await harness.addPasskey(OWNER), 'One'));
      expect(await keys.removeDevice(OTHER, first!.id)).toBe(false);
      expect(await keys.removeDevice(OWNER, first!.id)).toBe(true);
      expect(await keys.device(first!.id)).toBeNull();

      const credential = await harness.addPasskey(OWNER);
      const second = await keys.addDevice(device(credential, 'Two'));
      await harness.removePasskey(credential);
      expect(await keys.device(second!.id)).toBeNull();

      const third = await keys.addDevice(device(await harness.addPasskey(OWNER), 'Three'));
      await harness.deleteUser(OWNER);
      expect(await keys.device(third!.id)).toBeNull();
      expect(await keys.root(OWNER)).toBeNull();
    });

    test('a person locks their accounts once they have a root with a lock key; the first time stays', async () => {
      const keys = storage.system.keys;
      expect(await keys.setLocked(OWNER, NOW)).toBe(false);
      await keys.setRoot(OWNER, root('1'));
      expect(await keys.setLocked(OWNER, NOW)).toBe(true);
      expect(await keys.setLocked(OWNER, new Date(NOW.getTime() + 1000))).toBe(true);
      expect((await keys.root(OWNER))?.lockedAt).toEqual(NOW);
      expect((await keys.root(OTHER))?.lockedAt).toBeUndefined();
    });

    test('an account is locked in one write, replacing its earlier key and copies', async () => {
      const keys = storage.system.keys;
      const gmail = await storage.system.connections.save(account());
      const other = await storage.system.connections.save(account({ subject: 'g-2' }));
      const claude = await storage.system.agentKeys.add({
        userId: OWNER,
        clientId: 'claude',
        publicKey: 'agent-pub',
      });
      expect(await keys.accountKey(gmail.id)).toBeNull();
      await keys.lockAccount({
        connectionId: gmail.id,
        accountKey: 'row-k-1',
        copies: [{ agentKeyId: claude.id, permissionId: null, sealed: 'row-b-1' }],
        tokens: { accessToken: 'locked-access', refreshToken: 'locked-refresh' },
      });
      expect(await keys.accountKey(gmail.id)).toBe('row-k-1');
      expect(await storage.system.connections.secrets(gmail.id)).toEqual({
        accessToken: 'locked-access',
        refreshToken: 'locked-refresh',
      });
      expect(await keys.copies(gmail.id, claude.id)).toEqual([
        { connectionId: gmail.id, agentKeyId: claude.id, permissionId: null, sealed: 'row-b-1' },
      ]);

      await keys.lockAccount({
        connectionId: gmail.id,
        accountKey: 'row-k-2',
        copies: [],
        tokens: { accessToken: 'locked-again', refreshToken: null },
      });
      expect(await keys.accountKey(gmail.id)).toBe('row-k-2');
      expect(await keys.copies(gmail.id, claude.id)).toEqual([]);
      expect((await storage.system.connections.secrets(gmail.id))?.refreshToken).toBeNull();
      await keys.lockAccount({
        connectionId: other.id,
        accountKey: 'row-k-other',
        copies: [],
        tokens: { accessToken: 'a', refreshToken: null },
      });
      expect(await keys.accountKeys(OWNER)).toEqual([
        { connectionId: gmail.id, sealed: 'row-k-2' },
        { connectionId: other.id, sealed: 'row-k-other' },
      ]);
      expect(await keys.accountKeys(OTHER)).toEqual([]);
    });

    test('copies are kept per account, agent key and permission, and go with each', async () => {
      const keys = storage.system.keys;
      const gmail = await storage.system.connections.save(account());
      const claude = await storage.system.agentKeys.add({
        userId: OTHER,
        clientId: 'claude',
        publicKey: 'agent-pub',
      });
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.read',
          terms: {},
          termsKey: 'shared',
          purpose: 'Read email',
          requestedBy: 'claude',
          requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
          askedUntil: null,
        },
        NOW,
      );
      const copy = (permissionId: typeof permission.id | null, sealed: string) => ({
        connectionId: gmail.id,
        agentKeyId: claude.id,
        permissionId,
        sealed,
      });
      await keys.addCopies([copy(permission.id, 'shared-1'), copy(null, 'own-1')]);
      await keys.addCopies([copy(permission.id, 'shared-2')]);
      expect(await keys.copies(gmail.id, claude.id)).toEqual([
        copy(null, 'own-1'),
        copy(permission.id, 'shared-2'),
      ]);
      expect(await keys.copies(gmail.id, nothing('agentKey'))).toEqual([]);

      await harness.deleteUser(OTHER);
      expect(await keys.copies(gmail.id, claude.id)).toEqual([]);
    });

    test("a signed approval is kept with the holder's copies, replacing an earlier one", async () => {
      const keys = storage.system.keys;
      const gmail = await storage.system.connections.save(account());
      const claude = await storage.system.agentKeys.add({
        userId: OTHER,
        clientId: 'claude',
        publicKey: 'agent-pub',
      });
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.read',
          terms: {},
          termsKey: 'signed',
          purpose: 'Read email',
          requestedBy: 'claude',
          requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
          askedUntil: null,
        },
        NOW,
      );
      const copy = (sealed: string) => ({
        connectionId: gmail.id,
        agentKeyId: claude.id,
        permissionId: permission.id,
        sealed,
      });
      const signed = (signature: string) => ({
        permissionId: permission.id,
        statement: 'embassy approval v1',
        signature,
        signedAt: NOW,
      });
      expect(await keys.approval(permission.id)).toBeNull();
      const held = (sealed: string) => ({
        permissionId: permission.id,
        connectionId: gmail.id,
        holderId: OTHER,
        sealed,
      });
      await keys.addApproval(signed('sig-1'), [copy('row-b-1')], [held('row-h-1')]);
      await keys.addApproval(signed('sig-2'), [copy('row-b-2')], [held('row-h-2')]);
      expect(await keys.approval(permission.id)).toEqual(signed('sig-2'));
      expect(await keys.copies(gmail.id, claude.id)).toEqual([copy('row-b-2')]);
      expect(await keys.heldKeys(OTHER)).toEqual([held('row-h-2')]);
      expect(await keys.heldKeys(OWNER)).toEqual([]);

      await harness.deleteUser(OTHER);
      expect(await keys.approval(permission.id)).toBeNull();
      expect(await keys.heldKeys(OTHER)).toEqual([]);
    });

    test("a permission's copies go when it is forgotten, and an assistant's with its keys", async () => {
      const keys = storage.system.keys;
      const gmail = await storage.system.connections.save(account());
      const agent = (userId: typeof OWNER, clientId: string) =>
        storage.system.agentKeys.add({ userId, clientId, publicKey: `${clientId}-pub` });
      const claude = await agent(OTHER, 'claude');
      const chatgpt = await agent(OTHER, 'chatgpt');
      const mine = await agent(OWNER, 'claude');
      const { permission } = await storage.system.permissions.request(
        {
          ownerId: OWNER,
          holderId: OTHER,
          capability: 'mail.read',
          terms: {},
          termsKey: 'forgotten',
          purpose: 'Read email',
          requestedBy: 'claude',
          requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
          askedUntil: null,
        },
        NOW,
      );
      const copy = (agentKeyId: typeof claude.id, permissionId: typeof permission.id | null) => ({
        connectionId: gmail.id,
        agentKeyId,
        permissionId,
        sealed: `row-b-${agentKeyId}`,
      });
      const signed = {
        permissionId: permission.id,
        statement: 'embassy approval v1',
        signature: 'sig',
        signedAt: NOW,
      };
      await keys.addApproval(
        signed,
        [copy(claude.id, permission.id), copy(chatgpt.id, permission.id)],
        [{ permissionId: permission.id, connectionId: gmail.id, holderId: OTHER, sealed: 'h' }],
      );
      await keys.addCopies([copy(mine.id, null)]);

      await keys.forget(permission.id);
      expect(await keys.copies(gmail.id, claude.id)).toEqual([]);
      expect(await keys.copies(gmail.id, chatgpt.id)).toEqual([]);
      expect(await keys.heldKeys(OTHER)).toEqual([]);
      // What the device signed stays as a record.
      expect(await keys.approval(permission.id)).toEqual(signed);
      expect(await keys.copies(gmail.id, mine.id)).toEqual([copy(mine.id, null)]);

      await keys.addCopies([copy(claude.id, null), copy(chatgpt.id, null)]);
      expect(await storage.system.agentKeys.remove(OTHER, 'claude')).toBe(1);
      expect(await storage.system.agentKeys.remove(OTHER, 'claude')).toBe(0);
      expect(await storage.system.agentKeys.get(claude.id)).toBeNull();
      expect(await keys.copies(gmail.id, claude.id)).toEqual([]);
      expect(await keys.copies(gmail.id, chatgpt.id)).toEqual([copy(chatgpt.id, null)]);
      expect(await storage.system.agentKeys.get(mine.id)).not.toBeNull();
    });

    test('a hand-off is taken once, and an expired one goes when the next is kept', async () => {
      const keys = storage.system.keys;
      const handoff = (codeHash: string, expiresAt: Date) => ({
        codeHash,
        userId: OWNER,
        clientId: 'claude',
        sealed: `sealed-${codeHash}`,
        expiresAt,
      });
      const soon = new Date(NOW.getTime() + 600_000);
      await keys.addHandoff(handoff('old', new Date(NOW.getTime() - 1000)), NOW);
      await keys.addHandoff(handoff('new', soon), NOW);
      expect(await keys.takeHandoff('old')).toBeNull();
      expect(await keys.takeHandoff('new')).toEqual(handoff('new', soon));
      expect(await keys.takeHandoff('new')).toBeNull();

      await keys.addHandoff(handoff('gone', soon), NOW);
      await harness.deleteUser(OWNER);
      expect(await keys.takeHandoff('gone')).toBeNull();
    });
  });
}

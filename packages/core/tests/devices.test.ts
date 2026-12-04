import type { DeviceAsk, DeviceAskStore } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import {
  askHandle,
  b64url,
  Devices,
  fromB64url,
  openAnswer,
  readHandle,
  sealAnswer,
  supportsMlKem768,
} from '../src/index.ts';

/** Device asks in memory, as the storage backends keep them. */
function memoryAsks(): DeviceAskStore & { rows: DeviceAsk[] } {
  const rows: DeviceAsk[] = [];
  return {
    rows,
    async add(ask, now) {
      const row = {
        ...ask,
        id: idOf('deviceAsk', crypto.randomUUID()),
        answer: null,
        createdAt: now,
        answeredAt: null,
      };
      rows.push(row);
      return { ...row };
    },
    async get(id, now) {
      const row = rows.find((r) => r.id === id && r.expiresAt > now);
      return row ? { ...row } : null;
    },
    async open(key, now, limit) {
      return rows
        .filter(
          (r) =>
            r.ownerId === key.ownerId &&
            r.connectionId === key.connectionId &&
            r.answer === null &&
            r.expiresAt > now,
        )
        .slice(0, limit);
    },
    async answer(key, answer, now) {
      const row = rows.find(
        (r) => r.id === key.id && r.ownerId === key.ownerId && r.answer === null,
      );
      if (!row || row.connectionId !== key.connectionId) return false;
      Object.assign(row, { answer, answeredAt: now });
      return true;
    },
    async withdraw(id) {
      const at = rows.findIndex((r) => r.id === id && r.answer === null);
      if (at < 0) return false;
      rows.splice(at, 1);
      return true;
    },
    async removePermission(permissionId) {
      const before = rows.length;
      rows.splice(0, rows.length, ...rows.filter((r) => r.permissionId !== permissionId));
      return before - rows.length;
    },
  };
}

const WHO = {
  ownerId: idOf('user', 'owner'),
  connectionId: idOf('connection', 'phone'),
  capability: 'location.read',
  holderId: idOf('user', 'holder'),
  clientId: 'client',
};

describe('device answers', () => {
  test('a handle carries its ask and key, and a damaged one is refused', async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const id = crypto.randomUUID();
    const handle = await askHandle(idOf('deviceAsk', id), key);
    expect(await readHandle(handle)).toEqual({ askId: id, privateKey: key });
    const flipped = handle.slice(0, 10) + (handle[10] === 'A' ? 'B' : 'A') + handle.slice(11);
    expect(await readHandle(flipped)).toBeNull();
    expect(await readHandle('not a handle')).toBeNull();
    expect(await readHandle(crypto.randomUUID())).toBeNull();
  });

  test('an answer opens only with its ask’s key, and only for that ask', async () => {
    const store = memoryAsks();
    const devices = new Devices({ store, waitMs: 0 });
    const { handle } = (await devices.ask({
      ...WHO,
      permissionId: idOf('permission', 'p'),
      question: {},
    })) as {
      handle: string;
    };
    const ask = store.rows[0]!;
    const sealed = await sealAnswer({ latitude: 1 }, ask);
    const { privateKey } = (await readHandle(handle))!;
    expect(await openAnswer(sealed, ask, privateKey)).toEqual({ latitude: 1 });
    expect(
      await openAnswer(sealed, { ...ask, id: idOf('deviceAsk', crypto.randomUUID()) }, privateKey),
    ).toBeNull();
    expect(await openAnswer(sealed, ask, crypto.getRandomValues(new Uint8Array(32)))).toBeNull();
  });

  test('waits, then the answer comes to the handle, encrypted at rest', async () => {
    const store = memoryAsks();
    const devices = new Devices({ store, waitMs: 0 });
    const waiting = await devices.ask({
      ...WHO,
      permissionId: idOf('permission', 'p'),
      question: { kind: 'location' },
    });
    // Not answered yet is a result, not a failure.
    expect(waiting).toMatchObject({ waiting: true, handle: expect.any(String) });
    const handle = (waiting as { handle: string }).handle;
    const [open] = await devices.open(WHO);
    expect(open).toMatchObject({ question: { kind: 'location' }, answer: null });
    expect(
      await devices.answer(
        { ...WHO, connectionId: idOf('connection', 'other'), askId: open!.id },
        {},
      ),
    ).toBe(false);
    expect(await devices.answer({ ...WHO, askId: open!.id }, { latitude: 51.5 })).toBe(true);
    expect(await devices.answer({ ...WHO, askId: open!.id }, { latitude: 0 })).toBe(false);
    expect(store.rows[0]!.answer).not.toContain('51.5');
    expect(await devices.follow(handle, WHO)).toEqual({
      answer: { latitude: 51.5 },
      question: { kind: 'location' },
      handle,
    });
    // Another assistant with the same handle gets nothing.
    await expect(devices.follow(handle, { ...WHO, clientId: 'other' })).rejects.toMatchObject({
      reason: 'not_found',
    });
    await devices.forget(idOf('permission', 'p'));
    expect(await devices.named(handle)).toBeNull();
  });

  test('an answer that comes while the run waits is returned at once', async () => {
    const store = memoryAsks();
    let devices!: Devices;
    devices = new Devices({
      store,
      waitMs: 5000,
      decisions: {
        waitFor: async () => {
          const [open] = await devices.open(WHO);
          if (open) await devices.answer({ ...WHO, askId: open.id }, { latitude: 2 });
        },
      },
    });
    const got = await devices.ask({ ...WHO, permissionId: null, question: { kind: 'x' } });
    expect(got).toMatchObject({ answer: { latitude: 2 }, question: { kind: 'x' } });
    expect(await readHandle(got!.handle)).toMatchObject({ askId: store.rows[0]!.id });
  });

  test('a late answer to a change is withdrawn, so the device never acts on it', async () => {
    const store = memoryAsks();
    const devices = new Devices({ store, waitMs: 0 });
    const late = await devices.ask({
      ...WHO,
      permissionId: null,
      question: { kind: 'create' },
      withdrawIfLate: true,
    });
    expect(late).toBeNull();
    expect(store.rows).toEqual([]);
    expect(await devices.open(WHO)).toEqual([]);
  });

  test('an answer that came as the ask was withdrawn stands', async () => {
    const store = memoryAsks();
    let devices!: Devices;
    let answered = false;
    devices = new Devices({
      store: {
        ...store,
        // The device answers just before the withdrawal reaches the store.
        async withdraw(id) {
          const [open] = await devices.open(WHO);
          if (open) answered = await devices.answer({ ...WHO, askId: open.id }, { event_id: 'e' });
          return store.withdraw(id);
        },
      },
      waitMs: 0,
    });
    const got = await devices.ask({
      ...WHO,
      permissionId: null,
      question: { kind: 'create' },
      withdrawIfLate: true,
    });
    expect(answered).toBe(true);
    expect(got).toMatchObject({ answer: { event_id: 'e' } });
  });

  test('uses hybrid X25519 + ML-KEM-768 (v2) when WebCrypto supports ML-KEM-768 and keeps 71-char handles', async () => {
    expect(await supportsMlKem768()).toBe(true);
    const store = memoryAsks();
    const devices = new Devices({ store, waitMs: 0 });
    const waiting = (await devices.ask({
      ...WHO,
      permissionId: idOf('permission', 'p'),
      question: { kind: 'location' },
    })) as { handle: string };
    expect(waiting.handle).toHaveLength(71);
    const ask = store.rows[0]!;
    // Hybrid public key = 32-byte X25519 + 1184-byte ML-KEM-768 = 1216 bytes.
    expect(fromB64url(ask.publicKey).length).toBe(32 + 1184);
    const sealed = await sealAnswer({ latitude: 59.33 }, ask);
    const raw = fromB64url(sealed);
    expect(raw[0]).toBe(2);
    const { privateKey } = (await readHandle(waiting.handle))!;
    expect(await openAnswer(sealed, ask, privateKey)).toEqual({ latitude: 59.33 });
    // Tampering with either the X25519 ephemeral key or the ML-KEM ciphertext fails.
    const tamperedX25519 = new Uint8Array(raw);
    tamperedX25519[5]! ^= 1;
    expect(await openAnswer(b64url(tamperedX25519), ask, privateKey)).toBeNull();
    const tamperedKem = new Uint8Array(raw);
    tamperedKem[100]! ^= 1;
    expect(await openAnswer(b64url(tamperedKem), ask, privateKey)).toBeNull();
  });

  test('remains backward-compatible with v1 X25519 asks and answers', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const pub = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const priv = pkcs8.slice(-32);
    const store = memoryAsks();
    const ask = await store.add(
      {
        ...WHO,
        permissionId: null,
        question: { kind: 'location' },
        publicKey: pub,
        expiresAt: new Date(Date.now() + 60_000),
      },
      new Date(),
    );
    const sealed = await sealAnswer({ latitude: 10 }, ask);
    expect(fromB64url(sealed)[0]).toBe(1);
    await store.answer(
      { id: ask.id, ownerId: WHO.ownerId, connectionId: WHO.connectionId },
      sealed,
      new Date(),
    );
    const devices = new Devices({ store, waitMs: 0 });
    const handle = await askHandle(ask.id, priv);
    expect(await devices.follow(handle, WHO)).toEqual({
      answer: { latitude: 10 },
      question: { kind: 'location' },
      handle,
    });
  });
});

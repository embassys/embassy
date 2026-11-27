import { idOf, type AgentKey, type AgentKeyStore, type Id } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { AgentKeys, Vault } from '../src/index.ts';

const kai = { userId: idOf('user', 'kai'), clientId: 'claude' };

/** Keeps keys in memory, as the storage contract says a backend does. */
function memoryStore(): AgentKeyStore & { rows: AgentKey[] } {
  const rows: AgentKey[] = [];
  return {
    rows,
    async add(key) {
      const at = new Date();
      const row = { id: crypto.randomUUID() as Id<'agentKey'>, ...key, createdAt: at, usedAt: at };
      rows.push(row);
      return row;
    },
    async get(id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async list(userId, clientId) {
      return rows.filter(
        (row) => row.userId === userId && (clientId === undefined || row.clientId === clientId),
      );
    },
    async used(id, at) {
      const row = rows.find((one) => one.id === id);
      if (row) row.usedAt = at;
    },
    async remove(userId, clientId) {
      const before = rows.length;
      rows.splice(
        0,
        rows.length,
        ...rows.filter((row) => row.userId !== userId || row.clientId !== clientId),
      );
      return before - rows.length;
    },
  };
}

async function setUp() {
  const store = memoryStore();
  const vault = await Vault.fromKey(Vault.generateKey());
  return { store, vault, keys: new AgentKeys({ store, vault }) };
}

describe('agent keys', () => {
  test('a sign-in makes a key pair and keeps only its public half', async () => {
    const { store, keys } = await setUp();
    const sealed = await keys.issue(kai, null);
    expect(store.rows).toHaveLength(1);
    const [row] = store.rows;
    expect(row).toMatchObject({ userId: kai.userId, clientId: 'claude' });
    expect(JSON.stringify(store.rows)).not.toContain(sealed);
    const opened = await keys.open(sealed, kai);
    expect(opened).toMatchObject({ id: row!.id, publicKey: row!.publicKey });
    expect(opened!.privateKey.extractable).toBe(false);
  });

  test('the key opens what is encrypted to its public half', async () => {
    const { store, keys } = await setUp();
    const opened = await keys.open(await keys.issue(kai, null), kai);
    const recipient = await crypto.subtle.importKey(
      'raw',
      Uint8Array.from(atob(store.rows[0]!.publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      ),
      { name: 'X25519' },
      false,
      [],
    );
    const sender = (await crypto.subtle.generateKey({ name: 'X25519' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const theirs = await crypto.subtle.deriveBits(
      { name: 'X25519', public: recipient },
      sender.privateKey,
      256,
    );
    const ours = await crypto.subtle.deriveBits(
      { name: 'X25519', public: sender.publicKey },
      opened!.privateKey,
      256,
    );
    expect(new Uint8Array(ours)).toEqual(new Uint8Array(theirs));
  });

  test('a refresh carries the same key on and notes it', async () => {
    const { store, keys } = await setUp();
    const first = await keys.issue(kai, null);
    const before = store.rows[0]!.usedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await keys.issue(kai, first);
    expect(again).toBe(first);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]!.usedAt.getTime()).toBeGreaterThan(before.getTime());
  });

  test('a key from another person or assistant, or one no longer kept, is not carried', async () => {
    const { store, keys } = await setUp();
    const first = await keys.issue(kai, null);
    const other = { userId: idOf('user', 'ann'), clientId: 'claude' };
    expect(await keys.open(first, other)).toBeNull();
    expect(await keys.open(first, { ...kai, clientId: 'chatgpt' })).toBeNull();
    expect(await keys.issue(other, first)).not.toBe(first);
    expect(await keys.issue(kai, 'not sealed')).not.toBe(first);
    store.rows.splice(0, 1);
    expect(await keys.open(first, kai)).toBeNull();
    expect(await keys.issue(kai, first)).not.toBe(first);
  });

  test('a key sealed by another server does not open', async () => {
    const { keys } = await setUp();
    const elsewhere = await setUp();
    expect(await keys.open(await elsewhere.keys.issue(kai, null), kai)).toBeNull();
  });

  test("a child key differs by server, stays the same for one, and opens there as the assistant's key (D204)", async () => {
    const asker = await setUp();
    const owner = await setUp();
    const sealed = await asker.keys.issue(kai, null);
    const beta = await asker.keys.child(sealed, kai, 'beta');
    expect(beta).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await asker.keys.child(sealed, kai, 'beta')).toBe(beta);
    expect(await asker.keys.child(sealed, kai, 'gamma')).not.toBe(beta);
    expect(await asker.keys.child(sealed, { ...kai, clientId: 'chatgpt' }, 'beta')).toBeNull();
    // Another sign-in, another child.
    expect(await asker.keys.child(await asker.keys.issue(kai, null), kai, 'beta')).not.toBe(beta);

    const standIn = { userId: idOf('user', 'kai-at-alpha'), clientId: 'remote:1' };
    const adopted = await owner.keys.adopt(standIn, beta!);
    expect(owner.store.rows).toHaveLength(1);
    expect(JSON.stringify(owner.store.rows)).not.toContain(beta!);
    const opened = await owner.keys.open(adopted!, standIn);
    expect(opened).toMatchObject({ id: owner.store.rows[0]!.id });
    expect(opened!.publicKey).not.toBe(asker.store.rows[0]!.publicKey);
    // The same key again is the same row; something that is not a key is refused.
    await owner.keys.adopt(standIn, beta!);
    expect(owner.store.rows).toHaveLength(1);
    expect(await owner.keys.adopt(standIn, 'not-a-key')).toBeNull();
  });
});

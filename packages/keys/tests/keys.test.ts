import { describe, expect, test } from 'vite-plus/test';
import {
  contexts,
  deviceKeyFromPrf,
  approvalStatement,
  deviceStatement,
  joinCode,
  signInCode,
  formatSecret,
  fromB64url,
  KeyFormatError,
  isLockedToken,
  KeyMismatchError,
  lockAccountKey,
  lockToken,
  lockWithCode,
  makeAccountKey,
  makeSecret,
  openAccountKey,
  openToken,
  openWithCode,
  openWith,
  parseSecret,
  rootOf,
  sealTo,
  vouch,
  vouched,
  x25519FromBytes,
} from '../src/index.ts';
import vectors from './vectors.json' with { type: 'json' };

const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

describe('the secret', () => {
  test('is 32 characters, shown in groups of four, and read back however it was typed', async () => {
    const secret = await makeSecret();
    expect(secret).toMatch(/^[0-9A-HJKMNP-TV-Z]{32}$/);
    const shown = formatSecret(secret);
    expect(shown).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    expect(await parseSecret(shown)).toBe(secret);
    expect(await parseSecret(` ${shown.toLowerCase().replace(/-/g, ' ')} `)).toBe(secret);
    expect(await parseSecret(secret.replace(/0/g, 'O').replace(/1/g, 'l'))).toBe(secret);
  });

  test('a typo, a wrong length or a wrong character is caught before anything is tried', async () => {
    const last = vectors.secret.at(-1) === 'A' ? 'B' : 'A';
    await expect(parseSecret(vectors.secret.slice(0, -1) + last)).rejects.toThrow(KeyFormatError);
    await expect(parseSecret(vectors.secret.slice(1))).rejects.toThrow(KeyFormatError);
    await expect(parseSecret(`${vectors.secret.slice(0, -1)}U`)).rejects.toThrow(KeyFormatError);
  });
});

describe('the root', () => {
  test('opens account keys locked to its public half, only in their place', async () => {
    const root = await rootOf(await makeSecret());
    const key = makeAccountKey();
    const place = contexts.account('kai', 'gmail');
    const locked = await lockAccountKey(root.lock.publicKey, key, place);
    expect(await openAccountKey(root, locked, place)).toEqual(key);
    await expect(openAccountKey(root, locked, contexts.account('kai', 'gmail-2'))).rejects.toThrow(
      KeyMismatchError,
    );
    const other = await rootOf(await makeSecret());
    await expect(openAccountKey(other, locked, place)).rejects.toThrow(KeyMismatchError);
  });

  test('vouches for a device; another root or statement does not verify', async () => {
    const root = await rootOf(await makeSecret());
    const statement = deviceStatement({ userId: 'kai', credentialId: 'cred', publicKey: 'pub' });
    const signature = await vouch(root, statement);
    expect(await vouched(root.vouchPublicKey, statement, signature)).toBe(true);
    expect(await vouched(root.vouchPublicKey, `${statement}x`, signature)).toBe(false);
    const other = await rootOf(await makeSecret());
    expect(await vouched(other.vouchPublicKey, statement, signature)).toBe(false);
    expect(await vouched('not a key', statement, signature)).toBe(false);
  });

  test('a join code is six digits that change with the device (D206)', async () => {
    const device = { userId: 'kai', credentialId: 'cred', publicKey: 'pub' };
    const code = await joinCode(device);
    expect(code).toMatch(/^\d{6}$/);
    expect(await joinCode(device)).toBe(code);
    expect(await joinCode({ ...device, publicKey: 'pub2' })).not.toBe(code);
    expect(await joinCode({ ...device, credentialId: 'other' })).not.toBe(code);
    expect(await joinCode({ ...device, userId: 'ann' })).not.toBe(code);
  });

  test('a sign-in number is two digits from the person and the browser key (D231)', async () => {
    const ask = { userId: 'kai', publicKey: 'pub' };
    const code = await signInCode(ask);
    expect(code).toMatch(/^\d{2}$/);
    expect(await signInCode(ask)).toBe(code);
    const others = await Promise.all(
      ['pub2', 'pub3', 'pub4'].map((publicKey) => signInCode({ ...ask, publicKey })),
    );
    expect(others.some((other) => other !== code)).toBe(true);
  });

  test("an approval's statement names its accounts and agent keys in order, once each", () => {
    const base = {
      permissionId: 'perm',
      ownerId: 'kai',
      holderId: 'ann',
      capability: 'read_calendar',
      holderLockKey: null,
    };
    const one = approvalStatement({
      ...base,
      connectionIds: ['b', 'a', 'a'],
      agentKeyIds: ['y', 'x'],
    });
    expect(one).toBe('embassy approval v1\nperm\nkai\nann\nread_calendar\na,b\nx,y\nnone');
    expect(approvalStatement({ ...base, connectionIds: ['a'], agentKeyIds: ['x', 'y'] })).not.toBe(
      one,
    );
  });
});

describe('an account key', () => {
  test('locks tokens (Row A) and opens them only with itself, in their place', async () => {
    const key = makeAccountKey();
    const account = { ownerId: 'kai', connector: 'gmail', subject: '1' };
    const locked = await lockToken(key, 'ya29.token', contexts.token(account, 'access'));
    expect(isLockedToken(locked)).toBe(true);
    expect(isLockedToken('ya29.token')).toBe(false);
    expect(await openToken(key, locked, contexts.token(account, 'access'))).toBe('ya29.token');
    await expect(openToken(key, locked, contexts.token(account, 'refresh'))).rejects.toThrow(
      KeyMismatchError,
    );
    await expect(
      openToken(makeAccountKey(), locked, contexts.token(account, 'access')),
    ).rejects.toThrow(KeyMismatchError);
  });

  test("opens from an agent's copy (Row B) with the agent's pair only", async () => {
    const key = makeAccountKey();
    const agent = await x25519FromBytes(crypto.getRandomValues(new Uint8Array(32)));
    const place = contexts.agent(null, 'gmail', 'agent-1');
    const copy = await lockAccountKey(agent.publicKey, key, place);
    expect(await openAccountKey(agent, copy, place)).toEqual(key);
    await expect(
      openAccountKey(agent, copy, contexts.agent('permission', 'gmail', 'agent-1')),
    ).rejects.toThrow(KeyMismatchError);
    await expect(lockAccountKey(agent.publicKey, bytes(16, 1), place)).rejects.toThrow(
      KeyFormatError,
    );
  });
});

describe('what a device hands an assistant it lets in', () => {
  test('opens only with the same authorization code, in its place', async () => {
    const locked = await lockWithCode('code-1', bytes(64, 3), 'kai\nclaude');
    expect(await openWithCode('code-1', locked, 'kai\nclaude')).toEqual(bytes(64, 3));
    await expect(openWithCode('code-2', locked, 'kai\nclaude')).rejects.toThrow(KeyMismatchError);
    await expect(openWithCode('code-1', locked, 'kai\nchatgpt')).rejects.toThrow(KeyMismatchError);
  });
});

describe('values locked to a key', () => {
  test('open only with that key and in their place', async () => {
    const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
    const place = contexts.device('kai', 'phone');
    const sealed = await sealTo(device.publicKey, bytes(32, 7), place);
    expect(await openWith(device, sealed, place)).toEqual(bytes(32, 7));
    await expect(openWith(device, sealed, contexts.device('kai', 'laptop'))).rejects.toThrow(
      KeyMismatchError,
    );
    const other = await x25519FromBytes(crypto.getRandomValues(new Uint8Array(32)));
    await expect(openWith(other, sealed, place)).rejects.toThrow(KeyMismatchError);
    await expect(openWith(device, 'x1.a.b', place)).rejects.toThrow(KeyFormatError);
  });
});

describe('vectors for other clients (tests/vectors.json)', () => {
  test('the secret, root, device key and the locked values', async () => {
    expect(await parseSecret(vectors.secret)).toBe(vectors.secret);
    const root = await rootOf(await parseSecret(vectors.secret));
    expect(root.vouchPublicKey).toBe(vectors.vouchPublicKey);
    expect(root.lock.publicKey).toBe(vectors.lockPublicKey);
    const device = await deviceKeyFromPrf(fromB64url(vectors.prfOutput));
    expect(device.publicKey).toBe(vectors.devicePublicKey);
    expect(await openWith(device, vectors.rowD, contexts.device('kai', 'phone'))).toEqual(
      fromB64url(vectors.accountKey),
    );
    expect(await openAccountKey(root, vectors.rowK, contexts.account('kai', 'gmail'))).toEqual(
      fromB64url(vectors.accountKey),
    );
    expect(
      await vouched(
        vectors.vouchPublicKey,
        deviceStatement({
          userId: 'kai',
          credentialId: 'cred',
          publicKey: vectors.devicePublicKey,
        }),
        vectors.deviceVouch,
      ),
    ).toBe(true);
    expect(await joinCode({ userId: 'kai', credentialId: 'cred', publicKey: 'pub' })).toBe(
      vectors.joinCode,
    );
    expect(await signInCode({ userId: 'kai', publicKey: 'pub' })).toBe(vectors.signInCode);
  });
});

import type { SettingsStore } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import {
  DATA_KEY_SETTING,
  EXTERNAL_TAG,
  Keyring,
  KeyringError,
  secretProblem,
  secretRootKey,
  type RootKey,
} from '../src/index.ts';

/** Settings in memory, with the same create and swap rules as the backends. */
function memorySettings(): SettingsStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async create(key, value) {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    async swap(key, expected, value) {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      return true;
    },
    async put(key, value) {
      values.set(key, value);
    },
  };
}

const randomSecret = () => crypto.randomUUID() + crypto.randomUUID();

describe('deploy secret', () => {
  test('refuses short, example and typed values', () => {
    expect(secretProblem(undefined)).toMatch(/missing/);
    expect(secretProblem('short')).toMatch(/32 characters/);
    expect(secretProblem('replace-with-at-least-32-random-characters')).toMatch(/example/);
    expect(secretProblem('a'.repeat(40))).toMatch(/example or typed/);
    expect(secretProblem(randomSecret())).toBeNull();
  });
});

describe('keyring', () => {
  test('creates the data key once and opens it again', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const first = await Keyring.open({ secret, settings });
    const wrapped = settings.values.get(DATA_KEY_SETTING);
    expect(wrapped).toMatch(/^v1\./);
    const second = await Keyring.open({ secret, settings });
    expect(settings.values.get(DATA_KEY_SETTING)).toBe(wrapped);
    expect(second.authSecret).toBe(first.authSecret);
    expect(await second.vault.open(await first.vault.seal('token', 'ctx'), 'ctx')).toBe('token');
    expect(first.rotation).toBe('none');
  });

  test('two first starts at once share one data key', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const [a, b] = await Promise.all([
      Keyring.open({ secret, settings }),
      Keyring.open({ secret, settings }),
    ]);
    expect(a.authSecret).toBe(b.authSecret);
  });

  test('refuses another secret, naming how to rotate', async () => {
    const settings = memorySettings();
    await Keyring.open({ secret: randomSecret(), settings });
    await expect(Keyring.open({ secret: randomSecret(), settings })).rejects.toThrow(
      /EMBASSY_SECRET_PREVIOUS/,
    );
    await expect(
      Keyring.open({ secret: randomSecret(), previous: randomSecret(), settings }),
    ).rejects.toBeInstanceOf(KeyringError);
  });

  test('rotation rewraps the data key; sealed values and the auth secret stay', async () => {
    const settings = memorySettings();
    const oldSecret = randomSecret();
    const newSecret = randomSecret();
    const before = await Keyring.open({ secret: oldSecret, settings });
    const sealed = await before.vault.seal('token', 'ctx');
    const oldWrapped = settings.values.get(DATA_KEY_SETTING);

    const during = await Keyring.open({ secret: newSecret, previous: oldSecret, settings });
    expect(during.rotation).toBe('rotated');
    expect(settings.values.get(DATA_KEY_SETTING)).not.toBe(oldWrapped);
    expect(await during.vault.open(sealed, 'ctx')).toBe('token');
    expect(during.authSecret).toBe(before.authSecret);

    // The previous secret can go, and the old one no longer opens anything.
    const after = await Keyring.open({ secret: newSecret, settings });
    expect(after.rotation).toBe('none');
    await expect(Keyring.open({ secret: oldSecret, settings })).rejects.toThrow();
  });

  test('knows its own secret', async () => {
    const secret = randomSecret();
    const keyring = await Keyring.open({ secret, settings: memorySettings() });
    expect(await keyring.isSecret(secret)).toBe(true);
    expect(await keyring.isSecret(`${secret}x`)).toBe(false);
    expect(await keyring.isSecret('')).toBe(false);
  });

  test('hashes an address with a key of its data key, the same on every instance', async () => {
    const secret = randomSecret();
    const settings = memorySettings();
    const one = await Keyring.open({ secret, settings });
    const two = await Keyring.open({ secret, settings });
    const hash = await one.hashAddress('Guest@Example.com ');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await two.hashAddress('guest@example.com')).toBe(hash);
    expect(await one.hashAddress('other@example.com')).not.toBe(hash);
    // Not the address's plain SHA-256: another server's key gives another hash.
    const elsewhere = await Keyring.open({ secret, settings: memorySettings() });
    expect(await elsewhere.hashAddress('guest@example.com')).not.toBe(hash);
  });
});

/** A deployment's root key in memory, such as a KMS: seals with its own key, and can be made to fail. */
async function fakeRootKey(): Promise<RootKey & { calls: string[]; down: boolean }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
  const bytesOf = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  const fake = {
    calls: [] as string[],
    down: false,
    async seal(data: Uint8Array) {
      fake.calls.push('seal');
      if (fake.down)
        throw Object.assign(new Error('arn:aws:kms:secret-detail'), {
          name: 'KMSInvalidStateException',
        });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(data)),
      );
      return `${b64(iv)}:${b64(sealed)}`;
    },
    async open(wrapped: string) {
      fake.calls.push('open');
      if (fake.down)
        throw Object.assign(new Error('arn:aws:kms:secret-detail'), {
          name: 'AccessDeniedException',
        });
      const [iv, sealed] = wrapped.split(':');
      return new Uint8Array(
        await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytesOf(iv!) }, key, bytesOf(sealed!)),
      );
    },
  };
  return fake;
}

describe('a deployment’s root key seals the data key (D83)', () => {
  test('a first start stores the data key wrapped by it', async () => {
    const settings = memorySettings();
    const rootKey = await fakeRootKey();
    const secret = randomSecret();
    const first = await Keyring.open({ secret, settings, rootKey });
    expect(settings.values.get(DATA_KEY_SETTING)).toMatch(
      new RegExp(`^${EXTERNAL_TAG.replaceAll('.', '\\.')}`),
    );
    const sealed = await first.vault.seal('token', 'ctx');
    const again = await Keyring.open({ secret, settings, rootKey });
    expect(await again.vault.open(sealed, 'ctx')).toBe('token');
    expect(again.authSecret).toBe(first.authSecret);
  });

  test('a key the deploy secret wraps moves to it once; sealed values and the auth secret stay', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const before = await Keyring.open({ secret, settings });
    const sealed = await before.vault.seal('google-token', 'ctx');
    const rootKey = await fakeRootKey();
    const moved = await Keyring.open({ secret, settings, rootKey });
    expect(settings.values.get(DATA_KEY_SETTING)!.startsWith(EXTERNAL_TAG)).toBe(true);
    expect(await moved.vault.open(sealed, 'ctx')).toBe('google-token');
    expect(moved.authSecret).toBe(before.authSecret);
    // Later starts only unwrap.
    rootKey.calls.length = 0;
    await Keyring.open({ secret, settings, rootKey });
    expect(rootKey.calls).toEqual(['open']);
  });

  test('two instances moving it at once end with one stored key, the same for both', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const before = await Keyring.open({ secret, settings });
    const rootKey = await fakeRootKey();
    const [a, b] = await Promise.all([
      Keyring.open({ secret, settings, rootKey }),
      Keyring.open({ secret, settings, rootKey }),
    ]);
    expect(a.authSecret).toBe(before.authSecret);
    expect(b.authSecret).toBe(before.authSecret);
    expect(settings.values.get(DATA_KEY_SETTING)!.startsWith(EXTERNAL_TAG)).toBe(true);
  });

  test('a failing key service refuses the start, naming the cause and no value', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const rootKey = await fakeRootKey();
    await Keyring.open({ secret, settings, rootKey });
    rootKey.down = true;
    const refused = Keyring.open({ secret, settings, rootKey });
    await expect(refused).rejects.toBeInstanceOf(KeyringError);
    await expect(refused).rejects.toThrow(
      'could not open this database’s data key (AccessDeniedException)',
    );
    await expect(refused).rejects.not.toThrow('arn:');
    // Nor does a failing service on a first start store anything.
    const fresh = memorySettings();
    await expect(Keyring.open({ secret, settings: fresh, rootKey })).rejects.toThrow(
      'could not seal the data key (KMSInvalidStateException)',
    );
    expect(fresh.values.size).toBe(0);
  });

  test('without the key service, a moved key refuses the start', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    await Keyring.open({ secret, settings, rootKey: await fakeRootKey() });
    await expect(Keyring.open({ secret, settings })).rejects.toThrow(
      'sealed by a root key this server was not given',
    );
  });

  test('rotating the deploy secret after the move changes nothing but the secret', async () => {
    const settings = memorySettings();
    const old = randomSecret();
    const rootKey = await fakeRootKey();
    const first = await Keyring.open({ secret: old, settings, rootKey });
    const stored = settings.values.get(DATA_KEY_SETTING);
    const fresh = randomSecret();
    const rotated = await Keyring.open({ secret: fresh, previous: old, settings, rootKey });
    expect(rotated.authSecret).toBe(first.authSecret);
    expect(settings.values.get(DATA_KEY_SETTING)).toBe(stored);
    expect(await rotated.isSecret(fresh)).toBe(true);
    expect(await rotated.isSecret(old)).toBe(false);
    // And without the previous one set.
    expect((await Keyring.open({ secret: fresh, settings, rootKey })).authSecret).toBe(
      first.authSecret,
    );
  });

  test('a rotation and the move in one start', async () => {
    const settings = memorySettings();
    const old = randomSecret();
    const before = await Keyring.open({ secret: old, settings });
    const fresh = randomSecret();
    const rootKey = await fakeRootKey();
    const both = await Keyring.open({ secret: fresh, previous: old, settings, rootKey });
    expect(both.authSecret).toBe(before.authSecret);
    expect(settings.values.get(DATA_KEY_SETTING)!.startsWith(EXTERNAL_TAG)).toBe(true);
  });

  test('a secret root key of the deployment’s own opens its own values again', async () => {
    const settings = memorySettings();
    const rootKey = secretRootKey(randomSecret());
    const secret = randomSecret();
    const first = await Keyring.open({ secret, settings, rootKey });
    // A secret's values are stored untagged, whichever secret it is.
    expect(settings.values.get(DATA_KEY_SETTING)!.startsWith('v1.')).toBe(true);
    const again = await Keyring.open({ secret, settings, rootKey });
    expect(again.authSecret).toBe(first.authSecret);
  });

  test('a root key wrapping the secret’s stays the secret’s kind', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const before = await Keyring.open({ secret, settings });
    const stored = settings.values.get(DATA_KEY_SETTING)!;
    const inner = secretRootKey(secret);
    const logged: RootKey = { ...inner, seal: (dataKey) => inner.seal(dataKey) };
    const same = await Keyring.open({ secret, settings, rootKey: logged });
    expect(same.authSecret).toBe(before.authSecret);
    expect(settings.values.get(DATA_KEY_SETTING)).toBe(stored);
  });

  test('the default root key is the deploy secret’s, and its values are today’s', async () => {
    const settings = memorySettings();
    const secret = randomSecret();
    const before = await Keyring.open({ secret, settings });
    const stored = settings.values.get(DATA_KEY_SETTING)!;
    expect(stored.startsWith('v1.')).toBe(true);
    const same = await Keyring.open({ secret, settings, rootKey: secretRootKey(secret) });
    expect(same.authSecret).toBe(before.authSecret);
    expect(settings.values.get(DATA_KEY_SETTING)).toBe(stored);
  });
});

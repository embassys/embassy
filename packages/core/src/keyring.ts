/**
 * The server's keys.
 *
 * One random data key, kept in the database sealed by a root key, gives
 * everything else: the vault that seals tokens and settings, and Better
 * Auth's secret. The root key never lives in the database, so a database
 * dump alone opens nothing.
 *
 * By default the root key comes from the deploy secret (`EMBASSY_SECRET`,
 * `secretRootKey`), which lives in the provider's secret store. Rotating it
 * reseals the data key and nothing else: the self-hoster renames the old
 * secret to `EMBASSY_SECRET_PREVIOUS` and sets a new `EMBASSY_SECRET`; the
 * next start opens the data key with the previous secret and stores it sealed
 * with the new one, in one statement. Sessions, sealed tokens and assistants'
 * tokens keep working.
 *
 * A deployment may give its own root key instead (D83), such as a cloud KMS,
 * so a database dump and the deploy secret together open nothing either.
 * Each stored value says which kind of root key sealed it: today's values
 * (`v1.…`) the deploy secret's, `ext.v1.…` a deployment's. A start that finds
 * the data key sealed by the deploy secret while a deployment's root key is
 * configured opens it with the secret and reseals it with that root key,
 * once. There is no way back: a data key sealed by a deployment's root key
 * cannot be opened without it, and the server refuses to start. The deploy secret stays required, for the setup and
 * recovery pages.
 */
import type { SettingsStore } from '@embassys/storage';
import * as z from 'zod';
import { SEALED } from './sealed.ts';
import { b64url, fromB64url, Vault, type Box } from './vault.ts';

export const SECRET_MIN_LENGTH = 32;

/** The settings key that holds the wrapped data key. */
export const DATA_KEY_SETTING = 'data_key';
/** What a data key sealed by a deployment's own root key starts with in the settings store. */
export const EXTERNAL_TAG = 'ext.v1.';

/** The key that protects the data key (D83). */
export interface RootKey {
  /** Seals the data key for storage. */
  seal(dataKey: Uint8Array): Promise<string>;
  /** Opens what seal returned; throws when this root key did not seal it. */
  open(sealed: string): Promise<Uint8Array>;
  /** Whether a value it opens should be sealed again, as after rotating its secret. */
  stale?(sealed: string): Promise<boolean>;
  /**
   * `secret` for a root key from a deploy secret (`secretRootKey`), whose
   * values are stored untagged, as they always were; a deployment's own is
   * left without it, and its values are tagged `ext.v1.`. Kept by a root key
   * that wraps another, such as `{ ...secretRootKey(secret), seal: logged }`.
   */
  readonly kind?: 'secret';
}

const encoder = new TextEncoder();

/** Why a deploy secret is refused, or null when it is usable. */
export function secretProblem(secret: string | undefined): string | null {
  if (!secret) return 'is missing: set it to a random value of at least 32 characters';
  if (secret.length < SECRET_MIN_LENGTH)
    return `must be at least ${SECRET_MIN_LENGTH} characters; generate a random one`;
  // The example values in the repository, and values typed by hand.
  if (/replace|example|change.?me|secret-secret/i.test(secret) || new Set(secret).size < 12)
    return 'looks like an example or typed value; generate a random one';
  return null;
}

async function derive(
  material: Uint8Array<ArrayBuffer>,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('embassy'), info: encoder.encode(label) },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** The data key, base64url, sealed by the deploy secret's own key. */
type Wrapping = Box<string, void>;

function wrapping(secret: string): Promise<Wrapping> {
  return derive(encoder.encode(secret), 'embassy/wrap/v1').then(async (bytes) =>
    (await Vault.fromBytes(bytes)).box(SEALED.dataKey, z.string()),
  );
}

/** The secret's own key, which seals today's stored values (`v1.…`). */
async function openWith(kek: Wrapping, sealed: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    return fromB64url(await kek.open(sealed));
  } catch {
    return null;
  }
}

/** The default: the root key from `EMBASSY_SECRET` (and `EMBASSY_SECRET_PREVIOUS` while rotating). */
export function secretRootKey(secret: string, previous?: string): RootKey {
  const current = wrapping(secret);
  const old = previous ? wrapping(previous) : null;
  return {
    kind: 'secret',
    async seal(dataKey) {
      return (await current).seal(b64url(new Uint8Array(dataKey)));
    },
    async open(sealed) {
      const opened =
        (await openWith(await current, sealed)) ?? (old ? await openWith(await old, sealed) : null);
      if (!opened) throw new Error('not sealed by this secret');
      return opened;
    },
    async stale(sealed) {
      return (await openWith(await current, sealed)) === null;
    },
  };
}

export class KeyringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyringError';
  }
}

export interface KeyringOptions {
  /** `EMBASSY_SECRET`. */
  secret: string;
  /** `EMBASSY_SECRET_PREVIOUS`, set only while rotating. */
  previous?: string | undefined;
  settings: SettingsStore;
  /** The key that protects the data key; left out, `secretRootKey(secret, previous)` (D83). */
  rootKey?: RootKey | undefined;
}

/** A root key's error by its name only: its message may carry a key's identifier. */
function cause(error: unknown): string {
  return error instanceof Error && error.name ? error.name : 'an unknown error';
}

/**
 * `none`: no previous secret is set. `rotated`: a previous secret is set and
 * no longer needed (this start rewrapped the data key, or an earlier one did),
 * so the self-hoster can delete it.
 */
export type RotationState = 'none' | 'rotated';

export class Keyring {
  /** Seals provider tokens and secret settings. */
  readonly vault: Vault;
  /** Better Auth's secret: signs sessions and OAuth state. */
  readonly authSecret: string;
  readonly rotation: RotationState;
  private readonly setupDigest: Uint8Array<ArrayBuffer>;
  private readonly addressKey: Promise<CryptoKey>;

  private constructor(
    vault: Vault,
    authSecret: string,
    rotation: RotationState,
    setupDigest: Uint8Array<ArrayBuffer>,
    addressSalt: Uint8Array<ArrayBuffer>,
  ) {
    this.vault = vault;
    this.authSecret = authSecret;
    this.rotation = rotation;
    this.setupDigest = setupDigest;
    this.addressKey = crypto.subtle.importKey(
      'raw',
      addressSalt,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  }

  /**
   * An email address as the server keeps it where it must not keep the
   * address (D129): SHA-256 keyed with a salt from the data key (HMAC), of
   * the trimmed lowercase address, hex. The same on every instance; a
   * database dump alone cannot test an address against it.
   */
  async hashAddress(address: string): Promise<string> {
    const mac = await crypto.subtle.sign(
      'HMAC',
      await this.addressKey,
      encoder.encode(address.trim().toLowerCase()),
    );
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Opens the data key, creating it on the first start and rewrapping it
   * after a rotation. Throws `KeyringError` when neither secret opens it.
   */
  static async open(options: KeyringOptions): Promise<Keyring> {
    const problem = secretProblem(options.secret);
    if (problem) throw new KeyringError(`EMBASSY_SECRET ${problem}`);
    const { settings } = options;
    const fromSecret = secretRootKey(options.secret, options.previous);
    const root = options.rootKey ?? fromSecret;
    const external = root.kind !== 'secret';
    // Untagged values are a deploy secret's: the configured one's, or
    // EMBASSY_SECRET's when moving from it to a deployment's own root key.
    const secretKey = external ? fromSecret : root;

    /** The data key sealed by the configured root key, tagged with its kind. */
    async function sealed(dataKey: Uint8Array): Promise<string> {
      try {
        return (external ? EXTERNAL_TAG : '') + (await root.seal(dataKey));
      } catch (error) {
        throw new KeyringError(`The root key could not seal the data key (${cause(error)}).`);
      }
    }
    /** A stored value opened with the root key of its kind, and that key. */
    async function opened(
      stored: string,
    ): Promise<{ dataKey: Uint8Array<ArrayBuffer>; by: RootKey; body: string }> {
      if (!stored.startsWith(EXTERNAL_TAG)) {
        const dataKey = await secretKey.open(stored).catch(() => null);
        if (!dataKey)
          throw new KeyringError(
            options.previous
              ? 'Neither EMBASSY_SECRET nor EMBASSY_SECRET_PREVIOUS opens this database’s data key.'
              : 'EMBASSY_SECRET does not open this database’s data key. If you just changed it, set the old value as EMBASSY_SECRET_PREVIOUS.',
          );
        return { dataKey: new Uint8Array(dataKey), by: secretKey, body: stored };
      }
      if (!external)
        throw new KeyringError(
          'This database’s data key is sealed by a root key this server was not given, such as a key service.',
        );
      const body = stored.slice(EXTERNAL_TAG.length);
      let dataKey: Uint8Array;
      try {
        dataKey = await root.open(body);
      } catch (error) {
        throw new KeyringError(
          `The root key could not open this database’s data key (${cause(error)}).`,
        );
      }
      if (dataKey.length !== 32)
        throw new KeyringError('The root key gave back something that is not this data key.');
      return { dataKey: new Uint8Array(dataKey), by: root, body };
    }

    let stored = await settings.get(DATA_KEY_SETTING);
    if (stored === null) {
      const candidate = await sealed(crypto.getRandomValues(new Uint8Array(32)));
      // Two first starts at once: one insert wins and both use its key.
      stored = (await settings.create(DATA_KEY_SETTING, candidate))
        ? candidate
        : await settings.get(DATA_KEY_SETTING);
      if (stored === null) throw new KeyringError('The data key could not be stored.');
    }

    const first = await opened(stored);
    let dataKey = first.dataKey;
    // Sealed by the deploy secret while a deployment's root key is configured,
    // or by a rotated secret: the same data key, sealed by the configured one,
    // once. (Sealed by a deployment's root key with none configured, `opened`
    // has refused already.)
    if (stored.startsWith(EXTERNAL_TAG) !== external || (await first.by.stale?.(first.body))) {
      if (!(await settings.swap(DATA_KEY_SETTING, stored, await sealed(dataKey)))) {
        // Another instance resealed it first: its value holds the same key.
        const current = await settings.get(DATA_KEY_SETTING);
        if (current === null) throw new KeyringError('The data key could not be stored.');
        ({ dataKey } = await opened(current));
      }
    }

    return new Keyring(
      await Vault.fromBytes(await derive(dataKey, 'embassy/seal/v1')),
      b64url(await derive(dataKey, 'embassy/auth/v1')),
      options.previous ? 'rotated' : 'none',
      await derive(encoder.encode(options.secret), 'embassy/setup/v1'),
      await derive(dataKey, 'embassy/address-hash/v1'),
    );
  }

  /**
   * Whether `candidate` is the deploy secret, compared in constant time. The
   * setup page and the admin recovery page ask for it.
   */
  async isSecret(candidate: string): Promise<boolean> {
    const digest = await derive(encoder.encode(candidate), 'embassy/setup/v1');
    let difference = 0;
    for (let i = 0; i < digest.length; i++) difference |= digest[i]! ^ this.setupDigest[i]!;
    return difference === 0;
  }
}

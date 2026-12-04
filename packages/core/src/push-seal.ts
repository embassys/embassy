/**
 * Seals a notification to one phone in either v1 (RFC 8291 `aes128gcm`, P-256
 * ECDH) or v2 (hybrid X25519 + ML-KEM-768 with HKDF-SHA-256 and AES-256-GCM).
 *
 * A phone registers its public key and 16-byte auth secret; the server holds
 * only the public half. Each message uses a fresh ephemeral X25519 key, a fresh
 * ML-KEM-768 encapsulation (v2), and a fresh 16-byte salt, so central's relay
 * and Apple or Google carry bytes only that phone can open.
 */
import { b64url, fromB64url } from './vault.ts';

const PUBLIC_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
/** One record holds the whole message; notifications are far smaller. */
const RECORD_SIZE = 4096;
const TAG_BYTES = 16;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const X25519 = { name: 'X25519' } as const;
const MLKEM768 = 'ML-KEM-768';
const X25519_PUBLIC_BYTES = 32;
const MLKEM768_PUBLIC_BYTES = 1184;
const MLKEM768_CIPHERTEXT_BYTES = 1088;
const PUSH_V2_VERSION = 2;
/** `0x02 || X25519(32) || ML-KEM-768(1184)` */
export const PUSH_V2_PUBLIC_KEY_BYTES = 1 + X25519_PUBLIC_BYTES + MLKEM768_PUBLIC_BYTES;
/** ASCII `"EPQ2"` wire magic distinguishing v2 ciphertexts from RFC 8291 records. */
export const PUSH_V2_MAGIC = Uint8Array.from([0x45, 0x50, 0x51, 0x32]);
const PUSH_V2_HEADER_BYTES =
  PUSH_V2_MAGIC.length + SALT_BYTES + X25519_PUBLIC_BYTES + MLKEM768_CIPHERTEXT_BYTES;
/** Keeps base64url + APNs/FCM JSON envelope comfortably inside 4,096 bytes. */
const PUSH_V2_MAX_PLAINTEXT = 1700;
const encoder = new TextEncoder();

interface SubtleKemPush {
  generateKey(
    algorithm: string,
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<CryptoKeyPair>;
  importKey(
    format: 'raw-public' | 'raw-seed',
    keyData: Uint8Array<ArrayBuffer>,
    algorithm: string,
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<CryptoKey>;
  exportKey(format: 'raw-public' | 'raw-seed', key: CryptoKey): Promise<ArrayBuffer>;
  encapsulateBits(
    algorithm: string,
    encapsulationKey: CryptoKey,
  ): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>;
  decapsulateBits(
    algorithm: string,
    decapsulationKey: CryptoKey,
    ciphertext: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer>;
}

const subtleKem = crypto.subtle as unknown as Partial<SubtleKemPush>;

/** A device key or message that cannot be used. */
export class SealError extends Error {}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8),
  );
}

/** The content key and nonce both sides derive (RFC 8291 section 3.4, RFC 8188 section 2.2). */
async function keys(
  secret: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
): Promise<{ cek: CryptoKey; nonce: Uint8Array<ArrayBuffer> }> {
  const ikm = await hkdf(
    authSecret,
    secret,
    concat(encoder.encode('WebPush: info\0'), uaPublic, asPublic),
    32,
  );
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);
  return {
    cek: await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt', 'decrypt']),
    nonce,
  };
}

/** v2 hybrid KDF: SHA-256 transcript + HKDF-SHA-256 -> AES-256-GCM key & 12-byte nonce. */
async function keysV2(
  x25519Shared: Uint8Array<ArrayBuffer>,
  mlkemShared: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  recipientPublic: Uint8Array,
  ephemeralX25519Public: Uint8Array,
  mlkemCiphertext: Uint8Array,
): Promise<{ cek: CryptoKey; nonce: Uint8Array<ArrayBuffer> }> {
  const transcript = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      concat(
        encoder.encode('embassy-push-v2\0'),
        recipientPublic,
        ephemeralX25519Public,
        mlkemCiphertext,
      ),
    ),
  );
  const prkIkm = await hkdf(authSecret, concat(x25519Shared, mlkemShared), transcript, 32);
  const cek = await hkdf(salt, prkIkm, encoder.encode('embassy-push-v2:cek'), 32);
  const nonce = await hkdf(salt, prkIkm, encoder.encode('embassy-push-v2:nonce'), 12);
  return {
    cek: await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt', 'decrypt']),
    nonce,
  };
}

type ParsedDeviceKey =
  | {
      version: 1;
      key: CryptoKey;
      raw: Uint8Array<ArrayBuffer>;
      auth: Uint8Array<ArrayBuffer>;
    }
  | {
      version: 2;
      x25519Key: CryptoKey;
      mlkemKey: CryptoKey;
      raw: Uint8Array<ArrayBuffer>;
      auth: Uint8Array<ArrayBuffer>;
    };

/** A registration's key material (v1 P-256 or v2 hybrid X25519 + ML-KEM-768), or a `SealError`. */
async function deviceKey(publicKey: string, authSecret: string): Promise<ParsedDeviceKey> {
  let raw: Uint8Array<ArrayBuffer>;
  let auth: Uint8Array<ArrayBuffer>;
  try {
    raw = fromB64url(publicKey);
    auth = fromB64url(authSecret);
  } catch {
    throw new SealError('device key is not base64url');
  }
  if (auth.length !== AUTH_SECRET_BYTES) throw new SealError('auth_secret must be 16 bytes');
  if (raw.length === PUBLIC_KEY_BYTES && raw[0] === 4) {
    try {
      return {
        version: 1,
        key: await crypto.subtle.importKey('raw', raw, ECDH, true, []),
        raw,
        auth,
      };
    } catch {
      throw new SealError('public_key is not on P-256');
    }
  }
  if (raw.length === PUSH_V2_PUBLIC_KEY_BYTES && raw[0] === PUSH_V2_VERSION) {
    if (
      typeof subtleKem.importKey !== 'function' ||
      typeof subtleKem.encapsulateBits !== 'function'
    ) {
      throw new SealError('this runtime does not support ML-KEM-768 push sealing');
    }
    try {
      const x25519Key = await crypto.subtle.importKey(
        'raw',
        raw.slice(1, 1 + X25519_PUBLIC_BYTES),
        X25519,
        true,
        [],
      );
      const mlkemKey = await subtleKem.importKey(
        'raw-public',
        raw.slice(1 + X25519_PUBLIC_BYTES),
        MLKEM768,
        true,
        ['encapsulateBits'],
      );
      return { version: 2, x25519Key, mlkemKey, raw, auth };
    } catch {
      throw new SealError('public_key is not a valid hybrid X25519 + ML-KEM-768 key');
    }
  }
  throw new SealError(
    'public_key must be an uncompressed P-256 point or a v2 hybrid X25519 + ML-KEM-768 key',
  );
}

/** Validates whether `(publicKey, authSecret)` can seal a v1 or v2 push notification. */
export async function validatePushKey(publicKey: string, authSecret: string): Promise<boolean> {
  try {
    await deviceKey(publicKey, authSecret);
    return true;
  } catch {
    return false;
  }
}

/** A v2 hybrid push device keypair, for tests and TypeScript callers. */
export interface PushKeyPairV2 {
  x25519: CryptoKeyPair;
  mlkem: CryptoKeyPair;
  /** Unpadded base64url of `0x02 || X25519(32) || ML-KEM-768(1184)`. */
  publicKey: string;
  /** Unpadded base64url of 16 random auth bytes. */
  authSecret: string;
}

/** Generates a v2 hybrid X25519 + ML-KEM-768 push keypair. */
export async function generatePushKeyV2(): Promise<PushKeyPairV2> {
  if (typeof subtleKem.generateKey !== 'function') {
    throw new SealError('this runtime does not support ML-KEM-768');
  }
  const x25519 = (await crypto.subtle.generateKey(X25519, true, ['deriveBits'])) as CryptoKeyPair;
  const mlkem = await subtleKem.generateKey(MLKEM768, true, ['encapsulateBits', 'decapsulateBits']);
  const x25519Pub = new Uint8Array(await crypto.subtle.exportKey('raw', x25519.publicKey));
  const mlkemPub = new Uint8Array(await subtleKem.exportKey!('raw-public', mlkem.publicKey));
  const publicKey = b64url(concat(Uint8Array.of(PUSH_V2_VERSION), x25519Pub, mlkemPub));
  const authSecret = b64url(crypto.getRandomValues(new Uint8Array(AUTH_SECRET_BYTES)));
  return { x25519, mlkem, publicKey, authSecret };
}

/**
 * Encrypts `plaintext` for one device as either a v1 RFC 8291 `aes128gcm`
 * record or a v2 hybrid `X25519 + ML-KEM-768` `AES-256-GCM` payload, chosen
 * automatically from the device's registered `publicKey`.
 */
export async function sealPush(
  plaintext: Uint8Array,
  publicKey: string,
  authSecret: string,
  fixed: { ephemeral?: CryptoKeyPair; salt?: Uint8Array<ArrayBuffer> } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const device = await deviceKey(publicKey, authSecret);
  if (device.version === 2) {
    if (plaintext.length > PUSH_V2_MAX_PLAINTEXT) {
      throw new SealError('notification is too large for one v2 push');
    }
    const ephemeral =
      fixed.ephemeral ??
      ((await crypto.subtle.generateKey(X25519, true, ['deriveBits'])) as CryptoKeyPair);
    const ephX25519Pub = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
    const salt = fixed.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const x25519Shared = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'X25519', public: device.x25519Key },
        ephemeral.privateKey,
        256,
      ),
    );
    const { ciphertext, sharedKey } = await subtleKem.encapsulateBits!(MLKEM768, device.mlkemKey);
    const mlkemCt = new Uint8Array(ciphertext);
    const mlkemShared = new Uint8Array(sharedKey);
    const header = concat(PUSH_V2_MAGIC, salt, ephX25519Pub, mlkemCt);
    const { cek, nonce } = await keysV2(
      x25519Shared,
      mlkemShared,
      device.auth,
      salt,
      device.raw,
      ephX25519Pub,
      mlkemCt,
    );
    const plain = new Uint8Array(plaintext.length);
    plain.set(plaintext);
    const body = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: header },
        cek,
        plain,
      ),
    );
    return concat(header, body);
  }
  if (plaintext.length + 1 + TAG_BYTES > RECORD_SIZE)
    throw new SealError('notification is too large for one record');
  const ephemeral =
    fixed.ephemeral ??
    ((await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const salt = fixed.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: device.key }, ephemeral.privateKey, 256),
  );
  const { cek, nonce } = await keys(secret, device.auth, salt, device.raw, asPublic);
  // 0x02 marks the last (and only) record, with no further padding.
  const body = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      cek,
      concat(plaintext, Uint8Array.of(2)),
    ),
  );
  const header = new Uint8Array(SALT_BYTES + 5);
  header.set(salt);
  new DataView(header.buffer).setUint32(SALT_BYTES, RECORD_SIZE);
  header[SALT_BYTES + 4] = asPublic.length;
  return concat(header, asPublic, body);
}

/** Decrypts a v1 single-record message, as the apps do; for tests. */
export async function openPush(
  message: Uint8Array<ArrayBuffer>,
  device: CryptoKeyPair,
  authSecret: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (message.length < SALT_BYTES + 5 + PUBLIC_KEY_BYTES + TAG_BYTES)
    throw new SealError('message is too short');
  const salt = message.slice(0, SALT_BYTES);
  const idLength = message[SALT_BYTES + 4]!;
  const start = SALT_BYTES + 5;
  const asPublic = message.slice(start, start + idLength);
  const body = message.slice(start + idLength);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', device.publicKey));
  const sender = await crypto.subtle.importKey('raw', asPublic, ECDH, false, []);
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: sender }, device.privateKey, 256),
  );
  const { cek, nonce } = await keys(secret, fromB64url(authSecret), salt, uaPublic, asPublic);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, cek, body),
  );
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end--;
  if (padded[end - 1] !== 2) throw new SealError('message is not a final record');
  return padded.slice(0, end - 1);
}

/** Decrypts a v2 hybrid X25519 + ML-KEM-768 push notification, as the apps do; for tests. */
export async function openPushV2(
  message: Uint8Array<ArrayBuffer>,
  device: PushKeyPairV2,
): Promise<Uint8Array<ArrayBuffer>> {
  if (message.length < PUSH_V2_HEADER_BYTES + TAG_BYTES) {
    throw new SealError('v2 push message is too short');
  }
  for (let i = 0; i < PUSH_V2_MAGIC.length; i++) {
    if (message[i] !== PUSH_V2_MAGIC[i]) throw new SealError('message is not a v2 push');
  }
  if (typeof subtleKem.decapsulateBits !== 'function') {
    throw new SealError('this runtime does not support ML-KEM-768');
  }
  const saltStart = PUSH_V2_MAGIC.length;
  const x25519Start = saltStart + SALT_BYTES;
  const ctStart = x25519Start + X25519_PUBLIC_BYTES;
  const salt = message.slice(saltStart, x25519Start);
  const ephX25519Pub = message.slice(x25519Start, ctStart);
  const mlkemCt = message.slice(ctStart, PUSH_V2_HEADER_BYTES);
  const header = message.slice(0, PUSH_V2_HEADER_BYTES);
  const body = message.slice(PUSH_V2_HEADER_BYTES);
  const senderX25519 = await crypto.subtle.importKey('raw', ephX25519Pub, X25519, false, []);
  const x25519Shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'X25519', public: senderX25519 },
      device.x25519.privateKey,
      256,
    ),
  );
  const mlkemShared = new Uint8Array(
    await subtleKem.decapsulateBits(MLKEM768, device.mlkem.privateKey, mlkemCt),
  );
  const { cek, nonce } = await keysV2(
    x25519Shared,
    mlkemShared,
    fromB64url(device.authSecret),
    salt,
    fromB64url(device.publicKey),
    ephX25519Pub,
    mlkemCt,
  );
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: header }, cek, body),
  );
}

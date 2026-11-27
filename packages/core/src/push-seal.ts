/**
 * Seals a notification to one phone in the form the Embassys apps open
 * (docs/compatibility.md): RFC 8291 message encryption with RFC 8188
 * `aes128gcm`, the Web Push scheme.
 *
 * The phone keeps a P-256 private key and a 16-byte auth secret; the server
 * holds only the public half. Each message has a fresh ephemeral key and
 * salt, so central's relay and Apple or Google carry bytes only that phone
 * can open.
 */
import { fromB64url } from './vault.ts';

const PUBLIC_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
/** One record holds the whole message; notifications are far smaller. */
const RECORD_SIZE = 4096;
const TAG_BYTES = 16;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const encoder = new TextEncoder();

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

/** A registration's key material as bytes, or a `SealError` naming what is wrong. */
async function deviceKey(
  publicKey: string,
  authSecret: string,
): Promise<{ key: CryptoKey; raw: Uint8Array<ArrayBuffer>; auth: Uint8Array<ArrayBuffer> }> {
  let raw: Uint8Array<ArrayBuffer>;
  let auth: Uint8Array<ArrayBuffer>;
  try {
    raw = fromB64url(publicKey);
    auth = fromB64url(authSecret);
  } catch {
    throw new SealError('device key is not base64url');
  }
  if (raw.length !== PUBLIC_KEY_BYTES || raw[0] !== 4)
    throw new SealError('public_key must be an uncompressed P-256 point');
  if (auth.length !== AUTH_SECRET_BYTES) throw new SealError('auth_secret must be 16 bytes');
  try {
    return { key: await crypto.subtle.importKey('raw', raw, ECDH, true, []), raw, auth };
  } catch {
    throw new SealError('public_key is not on P-256');
  }
}

/**
 * Encrypts `plaintext` for one device as a single `aes128gcm` record. The
 * device's `publicKey` and `authSecret` are base64url, as it registered them.
 * `ephemeral` and `salt` are for tests that check a known answer.
 */
export async function sealPush(
  plaintext: Uint8Array,
  publicKey: string,
  authSecret: string,
  fixed: { ephemeral?: CryptoKeyPair; salt?: Uint8Array<ArrayBuffer> } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const device = await deviceKey(publicKey, authSecret);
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

/** Decrypts a single-record message, as the apps do; for tests. */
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

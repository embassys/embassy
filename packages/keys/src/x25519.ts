/**
 * Locking a value to someone's X25519 public key, and opening it with the
 * private key: a key pair made for each value, HKDF-SHA-256 over the shared
 * secret (salt: both public keys) and AES-256-GCM, as HPKE's base mode
 * (RFC 9180) without its framing. Used for a device's copy of the root
 * (Row D) and an agent's copy of an account key (Row B).
 *
 * Written `x1.<ephemeral public key>.<iv>.<ciphertext>`, each base64url.
 */
import {
  b64url,
  concat,
  copy,
  encoder,
  fromB64url,
  KeyFormatError,
  KeyMismatchError,
  type Bytes,
} from './bytes.ts';

const VERSION = 'x1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
/** What comes before a raw X25519 private key in its PKCS #8 form (RFC 8410). */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const X25519 = { name: 'X25519' } as const;

/** An X25519 key pair: the private key for WebCrypto, the public half as base64url. */
export interface X25519Pair {
  privateKey: CryptoKey;
  publicKey: string;
}

/** The pair whose private key is these 32 bytes (a random value or one derived from a secret). */
export async function x25519FromBytes(raw: Uint8Array): Promise<X25519Pair> {
  if (raw.length !== KEY_BYTES) throw new KeyFormatError('an X25519 key has 32 bytes');
  const pkcs8 = concat(PKCS8_PREFIX, raw);
  const extractable = await crypto.subtle.importKey('pkcs8', pkcs8, X25519, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', extractable);
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, X25519, false, ['deriveBits']);
  return { privateKey, publicKey: jwk.x! };
}

async function aesKey(shared: ArrayBuffer, salt: Bytes, context: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`embassy x25519 v1\n${context}`) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function publicKeyBytes(publicKey: string): Bytes {
  const raw = fromB64url(publicKey);
  if (raw.length !== KEY_BYTES) throw new KeyFormatError('an X25519 public key has 32 bytes');
  return raw;
}

/**
 * Locks `plain` to `publicKey`. `context` binds it to its place (whose row,
 * which account), so a value moved to another place does not open.
 */
export async function sealTo(publicKey: string, plain: Uint8Array, context: string) {
  const recipientRaw = publicKeyBytes(publicKey);
  const recipient = await crypto.subtle.importKey('raw', recipientRaw, X25519, false, []);
  const ephemeral = (await crypto.subtle.generateKey(X25519, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const shared = await crypto.subtle.deriveBits(
    { name: 'X25519', public: recipient },
    ephemeral.privateKey,
    256,
  );
  const key = await aesKey(shared, concat(ephemeralRaw, recipientRaw), context);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, copy(plain)),
  );
  return [VERSION, b64url(ephemeralRaw), b64url(iv), b64url(sealed)].join('.');
}

/** Opens what `sealTo` locked to this pair; `KeyMismatchError` when it is not for it. */
export async function openWith(pair: X25519Pair, sealed: string, context: string): Promise<Bytes> {
  const [version, ephemeralText, ivText, dataText, extra] = sealed.split('.');
  if (version !== VERSION || !ephemeralText || !ivText || !dataText || extra !== undefined)
    throw new KeyFormatError('not a value sealed to a key');
  const ephemeralRaw = publicKeyBytes(ephemeralText);
  const iv = fromB64url(ivText);
  if (iv.length !== IV_BYTES) throw new KeyFormatError('not a value sealed to a key');
  const ephemeral = await crypto.subtle.importKey('raw', ephemeralRaw, X25519, false, []);
  const shared = await crypto.subtle.deriveBits(
    { name: 'X25519', public: ephemeral },
    pair.privateKey,
    256,
  );
  const key = await aesKey(shared, concat(ephemeralRaw, publicKeyBytes(pair.publicKey)), context);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, fromB64url(dataText)),
    );
  } catch {
    throw new KeyMismatchError();
  }
}

/**
 * Ed25519 tenant keys, written as unpadded base64url.
 *
 * A tenant's private key is 32 raw bytes (the seed) kept in its secret store;
 * its public key is published in its handshake and pinned in the central
 * directory. A key ID (`kid`) is derived from the public key, so it never has
 * to be chosen or kept in step by hand. Everything here is WebCrypto, so it
 * runs unchanged on Workers, Deno, Bun and Node.
 */
import { b64url, fromB64url } from './encoding.ts';

export const ALG = 'ed25519';

const ED25519 = { name: 'Ed25519' } as const;

/** DER prefix of a PKCS #8 Ed25519 private key; the 32-byte seed follows it. */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** A tenant's signing key with its public half and key ID. */
export interface SigningKey {
  readonly privateKey?: CryptoKey | undefined;
  /** Custom signing callback (for example, backed by a cloud KMS). */
  readonly sign?: ((message: Uint8Array) => Promise<Uint8Array>) | undefined;
  /** Unpadded base64url of the 32-byte public key. */
  readonly publicKey: string;
  readonly kid: string;
}

/** A new random private key, as the text kept in `TENANT_SIGNING_KEY`. */
export async function generatePrivateText(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return b64url(pkcs8.slice(PKCS8_PREFIX.length));
}

/** Loads the private key text; throws when it is not a 32-byte Ed25519 seed. */
export async function loadPrivate(text: string): Promise<SigningKey> {
  const seed = fromB64url(text);
  if (seed.length !== 32) throw new Error('an Ed25519 private key is 32 bytes');
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + 32);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(seed, PKCS8_PREFIX.length);
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  if (!jwk.x) throw new Error('this runtime did not derive the Ed25519 public key');
  const publicKey = jwk.x;
  return { privateKey, publicKey, kid: await keyId(publicKey) };
}

/** Imports a published public key; throws when it is not 32 bytes. */
export async function loadPublic(text: string): Promise<CryptoKey> {
  const raw = fromB64url(text);
  if (raw.length !== 32) throw new Error('an Ed25519 public key is 32 bytes');
  return crypto.subtle.importKey('raw', raw, ED25519, false, ['verify']);
}

/** Wraps an external Ed25519 signer (such as a cloud KMS) as a federation `SigningKey`. */
export async function externalSigningKey(
  publicKey: string,
  sign: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<SigningKey> {
  if (fromB64url(publicKey).length !== 32) throw new Error('an Ed25519 public key is 32 bytes');
  return { publicKey, kid: await keyId(publicKey), sign };
}

/** A short, stable ID for a public key: the first 9 bytes of its SHA-256. */
export async function keyId(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromB64url(publicKey)));
  return b64url(digest.slice(0, 9));
}

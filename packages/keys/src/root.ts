/**
 * The root key a secret stands for, and what is derived from it (D198):
 *
 * - the lock key, X25519: its public half locks each account key (Row K), so
 *   the server can lock an account the moment it is connected, and only a
 *   device holding the root opens it again;
 * - the vouch key, Ed25519, which signs that a device is the person's, so a
 *   device set up with the secret is trusted without another device.
 *
 * The root itself is HKDF-SHA-256 of the secret's 32 characters; nothing
 * derived from it is ever sent anywhere but the two public halves.
 */
import { concat, encoder, fromB64url, hkdf, b64url } from './bytes.ts';
import type { Secret } from './secret.ts';
import { x25519FromBytes, type X25519Pair } from './x25519.ts';

const SALT = encoder.encode('embassy root v1');
/** What comes before a raw Ed25519 private key in its PKCS #8 form (RFC 8410). */
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** A person's root, opened from their secret; it never leaves their device. */
export interface Root {
  /** Opens account keys (Row K); its public half, base64url, is what the server locks them to. */
  readonly lock: X25519Pair;
  /** Signs that a device is theirs. */
  readonly vouchKey: CryptoKey;
  /** The vouch key's public half, base64url. */
  readonly vouchPublicKey: string;
}

export async function rootOf(secret: Secret): Promise<Root> {
  const root = await hkdf(encoder.encode(secret), SALT, 'embassy root key');
  const lock = await x25519FromBytes(await hkdf(root, SALT, 'embassy root: lock'));
  const seed = await hkdf(root, SALT, 'embassy root: vouch');
  const pkcs8 = concat(ED25519_PKCS8_PREFIX, seed);
  const extractable = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  const vouchPublicKey = (await crypto.subtle.exportKey('jwk', extractable)).x!;
  const vouchKey = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
  return { lock, vouchKey, vouchPublicKey };
}

/** Signs `statement` with the root's vouch key: base64url Ed25519. */
export async function vouch(root: Root, statement: string): Promise<string> {
  const signature = await crypto.subtle.sign('Ed25519', root.vouchKey, encoder.encode(statement));
  return b64url(new Uint8Array(signature));
}

/** Whether `signature` is the vouch key `publicKey`'s over `statement`. */
export async function vouched(publicKey: string, statement: string, signature: string) {
  try {
    const key = await crypto.subtle.importKey('raw', fromB64url(publicKey), 'Ed25519', false, [
      'verify',
    ]);
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      fromB64url(signature),
      encoder.encode(statement),
    );
  } catch {
    return false;
  }
}

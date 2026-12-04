/**
 * Federation tenant keys (`ed25519` and `ml-dsa-65`), written as unpadded base64url.
 *
 * A tenant's private key is a 32-byte seed kept in its secret store (raw base64url
 * for `ed25519`, or `mldsa65:<base64url>` for `ml-dsa-65`); its public key is
 * published in its handshake and pinned in the central directory (32 bytes for
 * `ed25519`, 1,952 bytes for `ml-dsa-65`). A key ID (`kid`) is derived from the
 * public key, so it never has to be chosen or kept in step by hand. Everything
 * here is native WebCrypto, so it runs with zero third-party crypto dependencies.
 */
import { b64url, fromB64url } from './encoding.ts';

export const ALG = 'ed25519';
export const ALG_ML_DSA_65 = 'ml-dsa-65';
export const ALGS = [ALG, ALG_ML_DSA_65] as const;
export type FederationAlg = (typeof ALGS)[number];

const ED25519 = { name: 'Ed25519' } as const;
const MLDSA65 = 'ML-DSA-65';
const MLDSA65_SEED_PREFIX = 'mldsa65:';
const ED25519_PUBLIC_BYTES = 32;
const MLDSA65_PUBLIC_BYTES = 1952;
const SEED_BYTES = 32;

/** DER prefix of a PKCS #8 Ed25519 private key; the 32-byte seed follows it. */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** Subset of Modern Algorithms WebCrypto for ML-DSA-65 (Node 24.7+, Workers). */
interface SubtleMlDsa {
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
  exportKey(format: 'jwk', key: CryptoKey): Promise<JsonWebKey & { pub?: string }>;
}

const subtleMlDsa = crypto.subtle as unknown as Partial<SubtleMlDsa>;

/** A tenant's signing key with its algorithm, public half and key ID. */
export interface SigningKey {
  readonly alg?: FederationAlg | undefined;
  readonly privateKey?: CryptoKey | undefined;
  /** Custom signing callback (for example, backed by a cloud KMS). */
  readonly sign?: ((message: Uint8Array) => Promise<Uint8Array>) | undefined;
  /** Unpadded base64url of the raw public key (32 bytes for ed25519, 1952 bytes for ml-dsa-65). */
  readonly publicKey: string;
  readonly kid: string;
}

/** Infers the federation signing algorithm from a base64url raw public key's length. */
export function keyAlg(publicKey: string): FederationAlg {
  const len = fromB64url(publicKey).length;
  if (len === ED25519_PUBLIC_BYTES) return ALG;
  if (len === MLDSA65_PUBLIC_BYTES) return ALG_ML_DSA_65;
  throw new Error('a federation public key is 32 bytes (ed25519) or 1952 bytes (ml-dsa-65)');
}

/** Whether `value` is a supported federation signing algorithm identifier. */
export function isFederationAlg(value: unknown): value is FederationAlg {
  return value === ALG || value === ALG_ML_DSA_65;
}

/** A new random private key, as the text kept in `TENANT_SIGNING_KEY`. */
export async function generatePrivateText(alg: FederationAlg = ALG): Promise<string> {
  if (alg === ALG_ML_DSA_65) {
    if (typeof subtleMlDsa.generateKey !== 'function') {
      throw new Error('this runtime does not support WebCrypto ML-DSA-65');
    }
    const pair = await subtleMlDsa.generateKey(MLDSA65, true, ['sign', 'verify']);
    const seed = new Uint8Array(await subtleMlDsa.exportKey!('raw-seed', pair.privateKey));
    return `${MLDSA65_SEED_PREFIX}${b64url(seed)}`;
  }
  const pair = (await crypto.subtle.generateKey(ED25519, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return b64url(pkcs8.slice(PKCS8_PREFIX.length));
}

/** Loads the private key text (`ed25519` 32-byte seed or `mldsa65:<32-byte seed>`). */
export async function loadPrivate(text: string): Promise<SigningKey> {
  if (text.startsWith(MLDSA65_SEED_PREFIX)) {
    const seed = fromB64url(text.slice(MLDSA65_SEED_PREFIX.length));
    if (seed.length !== SEED_BYTES) throw new Error('an ML-DSA-65 private seed is 32 bytes');
    if (typeof subtleMlDsa.importKey !== 'function') {
      throw new Error('this runtime does not support WebCrypto ML-DSA-65');
    }
    const privateKey = await subtleMlDsa.importKey('raw-seed', seed, MLDSA65, true, ['sign']);
    const jwk = await subtleMlDsa.exportKey!('jwk', privateKey);
    if (typeof jwk.pub !== 'string') {
      throw new Error('this runtime did not derive the ML-DSA-65 public key');
    }
    const publicKey = jwk.pub;
    return { alg: ALG_ML_DSA_65, privateKey, publicKey, kid: await keyId(publicKey) };
  }
  const seed = fromB64url(text);
  if (seed.length !== SEED_BYTES) throw new Error('an Ed25519 private key is 32 bytes');
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + SEED_BYTES);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(seed, PKCS8_PREFIX.length);
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  if (!jwk.x) throw new Error('this runtime did not derive the Ed25519 public key');
  const publicKey = jwk.x;
  return { alg: ALG, privateKey, publicKey, kid: await keyId(publicKey) };
}

/** Imports a published public key (`ed25519` 32 bytes or `ml-dsa-65` 1,952 bytes). */
export async function loadPublic(text: string, expectedAlg?: FederationAlg): Promise<CryptoKey> {
  const raw = fromB64url(text);
  if (raw.length === ED25519_PUBLIC_BYTES) {
    if (expectedAlg && expectedAlg !== ALG) throw new Error(`expected ${expectedAlg} public key`);
    return crypto.subtle.importKey('raw', raw, ED25519, false, ['verify']);
  }
  if (raw.length === MLDSA65_PUBLIC_BYTES) {
    if (expectedAlg && expectedAlg !== ALG_ML_DSA_65) {
      throw new Error(`expected ${expectedAlg} public key`);
    }
    if (typeof subtleMlDsa.importKey !== 'function') {
      throw new Error('this runtime does not support WebCrypto ML-DSA-65');
    }
    return subtleMlDsa.importKey('raw-public', raw, MLDSA65, false, ['verify']);
  }
  throw new Error('an Ed25519 public key is 32 bytes and an ML-DSA-65 public key is 1952 bytes');
}

/** Wraps an external signer (such as a cloud KMS) as a federation `SigningKey`. */
export async function externalSigningKey(
  publicKey: string,
  sign: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<SigningKey> {
  const alg = keyAlg(publicKey);
  return { alg, publicKey, kid: await keyId(publicKey), sign };
}

/** A short, stable ID for a public key: the first 9 bytes of its SHA-256. */
export async function keyId(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromB64url(publicKey)));
  return b64url(digest.slice(0, 9));
}

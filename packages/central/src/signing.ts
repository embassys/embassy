/**
 * Signed server-to-server calls: a fixed profile of HTTP Message Signatures.
 *
 * Every tenant-to-central and tenant-to-tenant call is signed (RFC 9421) with
 * the sending tenant's Ed25519 key over the method, the full target URI and the
 * body's digest (RFC 9530), with a creation time and a one-time nonce. The key
 * ID is `<tenant>#<kid>`, which the receiver looks up in the directory.
 *
 * Only this profile is accepted: one signature labelled `sig1` covering exactly
 * these components. A receiver rebuilds the target URI from its own public
 * address, so a proxy in front of it can't change what was signed. This must
 * stay byte-for-byte compatible with central and other servers
 * (docs/compatibility.md); the shared vectors in `tests/vectors.json`, made
 * from the reference implementation, hold both sides to it.
 */
import { b64, b64url, constantTimeEqual, fromB64, utf8, type Bytes } from './encoding.ts';
import { ALG, ALG_ML_DSA_65, keyAlg, type FederationAlg, type SigningKey } from './keys.ts';
import { validName } from './names.ts';

export const LABEL = 'sig1';
const COMPONENTS = ['"@method"', '"@target-uri"', '"content-digest"'] as const;
/** How old a signature may be, and how far ahead of the receiver's clock. */
export const MAX_AGE_SECONDS = 300;
export const MAX_SKEW_SECONDS = 60;

const INPUT =
  /^sig1=\("@method" "@target-uri" "content-digest"\);created=(\d{1,12});nonce="([A-Za-z0-9_-]{16,64})";keyid="([a-z0-9-]{2,31})#([A-Za-z0-9_-]{4,64})";alg="(ed25519|ml-dsa-65)"$/;
const SIGNATURE = /^sig1=:([A-Za-z0-9+/]+={0,2}):$/;

export type SignatureFailure =
  | 'signature_missing'
  | 'signature_malformed'
  | 'signature_expired'
  | 'signature_from_future'
  | 'digest_mismatch'
  | 'unknown_key'
  | 'signature_invalid'
  | 'signature_replayed'
  | 'not_central'
  | 'key_changed'
  | 'central_keys_unavailable';

/** A call whose signature is missing, malformed, stale, replayed or wrong. */
export class SignatureError extends Error {
  readonly reason: SignatureFailure;

  constructor(reason: SignatureFailure) {
    super(reason);
    this.reason = reason;
    this.name = 'SignatureError';
  }
}

/** Who signed a verified call. */
export interface Signed {
  readonly tenant: string;
  readonly kid: string;
  readonly created: number;
  readonly nonce: string;
}

export async function contentDigest(body: Bytes): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  return `sha-256=:${b64(hash)}:`;
}

function params(
  created: number,
  nonce: string,
  tenant: string,
  kid: string,
  alg: FederationAlg = ALG,
): string {
  return `(${COMPONENTS.join(' ')});created=${created};nonce="${nonce}";keyid="${tenant}#${kid}";alg="${alg}"`;
}

function base(method: string, targetUri: string, digest: string, signatureParams: string): Bytes {
  return utf8.encode(
    `"@method": ${method.toUpperCase()}\n` +
      `"@target-uri": ${targetUri}\n` +
      `"content-digest": ${digest}\n` +
      `"@signature-params": ${signatureParams}`,
  );
}

function randomNonce(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(18)));
}

export interface SignOptions {
  key: SigningKey;
  tenant: string;
  /** Seconds since the epoch; defaults to now. */
  now?: number;
  nonce?: string;
}

/** The headers that sign this call: Content-Digest, Signature-Input and Signature. */
export async function sign(
  method: string,
  targetUri: string,
  body: Bytes,
  { key, tenant, now, nonce }: SignOptions,
): Promise<Record<'Content-Digest' | 'Signature-Input' | 'Signature', string>> {
  if (!validName(tenant)) throw new Error('not a tenant name');
  const created = Math.floor(now ?? Date.now() / 1000);
  const digest = await contentDigest(body);
  const alg = key.alg ?? keyAlg(key.publicKey);
  const signatureParams = params(created, nonce ?? randomNonce(), tenant, key.kid, alg);
  const signingBase = base(method, targetUri, digest, signatureParams);
  let signature: Bytes;
  if (key.sign) {
    const raw = await key.sign(signingBase);
    signature = new Uint8Array(raw.length);
    signature.set(raw);
  } else if (key.privateKey) {
    const webCryptoAlg = alg === ALG_ML_DSA_65 ? 'ML-DSA-65' : 'Ed25519';
    signature = new Uint8Array(await crypto.subtle.sign(webCryptoAlg, key.privateKey, signingBase));
  } else {
    throw new Error('signing key has neither sign callback nor privateKey');
  }
  return {
    'Content-Digest': digest,
    'Signature-Input': `${LABEL}=${signatureParams}`,
    Signature: `${LABEL}=:${b64(signature)}:`,
  };
}

/** Returns that tenant's current public key with that ID, or null. */
export type KeyLookup = (tenant: string, kid: string) => Promise<CryptoKey | null>;
/** Records the nonce for `ttlSeconds`; returns false when it was seen before. */
export type NonceCheck = (keyid: string, nonce: string, ttlSeconds: number) => Promise<boolean>;

export interface VerifyOptions {
  lookup: KeyLookup;
  remember: NonceCheck;
  now?: number;
}

function header(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null) throw new SignatureError('signature_missing');
  return value.trim();
}

/** Checks a call's signature and returns who signed it, or throws SignatureError. */
export async function verify(
  method: string,
  targetUri: string,
  headers: Headers,
  body: Bytes,
  { lookup, remember, now }: VerifyOptions,
): Promise<Signed> {
  const match = INPUT.exec(header(headers, 'signature-input'));
  const signature = SIGNATURE.exec(header(headers, 'signature'));
  if (!match || !signature) throw new SignatureError('signature_malformed');
  const created = Number(match[1]);
  const nonce = match[2]!;
  const tenant = match[3]!;
  const kid = match[4]!;
  const alg = match[5]! as FederationAlg;
  const clock = now ?? Date.now() / 1000;
  if (created < clock - MAX_AGE_SECONDS) throw new SignatureError('signature_expired');
  if (created > clock + MAX_SKEW_SECONDS) throw new SignatureError('signature_from_future');
  const digest = header(headers, 'content-digest');
  if (!constantTimeEqual(digest, await contentDigest(body))) {
    throw new SignatureError('digest_mismatch');
  }
  const publicKey = await lookup(tenant, kid);
  if (!publicKey) throw new SignatureError('unknown_key');
  const webCryptoAlg = alg === ALG_ML_DSA_65 ? 'ML-DSA-65' : 'Ed25519';
  if (publicKey.algorithm.name !== webCryptoAlg) {
    throw new SignatureError('signature_invalid');
  }
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      webCryptoAlg,
      publicKey,
      fromB64(signature[1]!),
      base(method, targetUri, digest, params(created, nonce, tenant, kid, alg)),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new SignatureError('signature_invalid');
  // Only after the signature holds, so nobody can burn another tenant's nonces.
  if (!(await remember(`${tenant}#${kid}`, nonce, MAX_AGE_SECONDS + MAX_SKEW_SECONDS))) {
    throw new SignatureError('signature_replayed');
  }
  return { tenant, kid, created, nonce };
}

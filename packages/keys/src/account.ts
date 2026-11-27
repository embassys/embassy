/**
 * An account's key (D198, D200): 32 random bytes made when the account is
 * connected or locked. It locks the account's provider tokens (Row A,
 * AES-256-GCM); a copy is locked to the person's root (Row K) and to each
 * agent key allowed to use the account (Row B), each with `sealTo`.
 *
 * Row A is written `a1.<iv>.<ciphertext>`, each base64url.
 */
import {
  b64url,
  copy,
  encoder,
  fromB64url,
  hkdf,
  KeyFormatError,
  KeyMismatchError,
  random,
  type Bytes,
} from './bytes.ts';
import type { Root } from './root.ts';
import { openWith, sealTo, type X25519Pair } from './x25519.ts';

const ACCOUNT_KEY_BYTES = 32;
const IV_BYTES = 12;
const ROW_A = 'a1';

/** A new account key. */
export function makeAccountKey(): Bytes {
  return random(ACCOUNT_KEY_BYTES);
}

function checked(accountKey: Uint8Array): Bytes {
  if (accountKey.length !== ACCOUNT_KEY_BYTES)
    throw new KeyFormatError('an account key has 32 bytes');
  return copy(accountKey);
}

/** A copy of an account key locked to a public key: the root's lock key (Row K) or an agent's (Row B). */
export async function lockAccountKey(publicKey: string, accountKey: Uint8Array, context: string) {
  return sealTo(publicKey, checked(accountKey), context);
}

/** Opens a copy `lockAccountKey` made, with the root (Row K) or an agent's pair (Row B). */
export async function openAccountKey(
  holder: Root | X25519Pair,
  sealed: string,
  context: string,
): Promise<Bytes> {
  const pair = 'lock' in holder ? holder.lock : holder;
  return checked(await openWith(pair, sealed, context));
}

async function aes(accountKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', checked(accountKey), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

/** Whether a stored token is locked with an account key (Row A). */
export function isLockedToken(value: string): boolean {
  return value.startsWith(`${ROW_A}.`);
}

/** Row A: a provider token locked with its account's key, bound to its place by `context`. */
export async function lockToken(accountKey: Uint8Array, token: string, context: string) {
  const iv = random(IV_BYTES);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(`embassy row a v1\n${context}`) },
    await aes(accountKey),
    encoder.encode(token),
  );
  return [ROW_A, b64url(iv), b64url(new Uint8Array(sealed))].join('.');
}

/** Opens Row A; `KeyMismatchError` when another key locked it or it belongs elsewhere. */
export async function openToken(accountKey: Uint8Array, sealed: string, context: string) {
  const [version, ivText, dataText, extra] = sealed.split('.');
  if (version !== ROW_A || !ivText || !dataText || extra !== undefined)
    throw new KeyFormatError('not a locked token');
  const key = await aes(accountKey);
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromB64url(ivText),
        additionalData: encoder.encode(`embassy row a v1\n${context}`),
      },
      key,
      fromB64url(dataText),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new KeyMismatchError();
  }
}

const HANDOFF = 'h1';
const HANDOFF_SALT = encoder.encode('embassy sign-in v1');

async function codeKey(code: string): Promise<CryptoKey> {
  const raw = await hkdf(encoder.encode(code), HANDOFF_SALT, 'embassy sign-in: account keys');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * Locks `plain` with a key derived from an assistant's authorization code
 * (D201), written `h1.<iv>.<ciphertext>`: what a person's device hands an
 * assistant they let in opens only with the code the assistant holds.
 */
export async function lockWithCode(code: string, plain: Uint8Array, context: string) {
  const iv = random(IV_BYTES);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(`embassy sign-in v1\n${context}`) },
    await codeKey(code),
    copy(plain),
  );
  return [HANDOFF, b64url(iv), b64url(new Uint8Array(sealed))].join('.');
}

/** Opens what `lockWithCode` locked; `KeyMismatchError` for another code or place. */
export async function openWithCode(code: string, sealed: string, context: string): Promise<Bytes> {
  const [version, ivText, dataText, extra] = sealed.split('.');
  if (version !== HANDOFF || !ivText || !dataText || extra !== undefined)
    throw new KeyFormatError('not a hand-off');
  const key = await codeKey(code);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: fromB64url(ivText),
          additionalData: encoder.encode(`embassy sign-in v1\n${context}`),
        },
        key,
        fromB64url(dataText),
      ),
    );
  } catch {
    throw new KeyMismatchError();
  }
}

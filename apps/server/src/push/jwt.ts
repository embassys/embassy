/**
 * The signed tokens Apple and Google take (RFC 7515), made with Web Crypto
 * so they work on every platform: ES256 for Apple's provider token, RS256 for
 * Google's service-account grant.
 */
import { b64url } from '@embassys/core';

const utf8 = new TextEncoder();

/** The DER bytes of a PEM key, refusing anything but a PKCS #8 private key. */
export function pemBody(pem: string): Uint8Array<ArrayBuffer> {
  // Keys pasted into one-line settings keep their line breaks as `\n`.
  const text = pem.replaceAll('\\n', '\n').trim();
  const match =
    /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----$/.exec(text);
  if (!match) throw new Error('not a PKCS #8 private key');
  const raw = atob(match[1]!.replace(/\s+/g, ''));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** An ES256 signing key from Apple's `.p8` file. */
export function es256Key(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemBody(pem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

/** An RS256 signing key from a Google service account's `private_key`. */
export function rs256Key(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemBody(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/** A compact JWS over `claims`, signed with `key` (ES256 or RS256, from the key's algorithm). */
export async function signJwt(
  key: CryptoKey,
  header: Record<string, string>,
  claims: Record<string, unknown>,
): Promise<string> {
  const alg = key.algorithm.name === 'ECDSA' ? 'ES256' : 'RS256';
  const input = `${b64url(utf8.encode(JSON.stringify({ alg, typ: 'JWT', ...header })))}.${b64url(
    utf8.encode(JSON.stringify(claims)),
  )}`;
  const params =
    alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' };
  // Web Crypto's ECDSA signature is r and s side by side, which is JWS's form.
  const signature = new Uint8Array(await crypto.subtle.sign(params, key, utf8.encode(input)));
  return `${input}.${b64url(signature)}`;
}

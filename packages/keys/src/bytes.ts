/** Bytes, base64url and the HKDF every key here is derived with. */

export type Bytes = Uint8Array<ArrayBuffer>;

export const encoder = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let text = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Bytes from base64url; throws `KeyFormatError` when it is not. */
export function fromB64url(text: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new KeyFormatError('not base64url');
  const clean = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(clean + '='.repeat((4 - (clean.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function random(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** HKDF-SHA-256 of `ikm`, `length` bytes, with a text label as its info. */
export async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, length = 32) {
  const key = await crypto.subtle.importKey('raw', copy(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: copy(salt), info: encoder.encode(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export function copy(bytes: Uint8Array): Bytes {
  return Uint8Array.from(bytes);
}

/** A value that is not what its place holds: a malformed key, secret or sealed value. */
export class KeyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyFormatError';
  }
}

/** A sealed value that does not open: another key's, edited, or bound to something else. */
export class KeyMismatchError extends Error {
  constructor(message = 'it does not open with this key') {
    super(message);
    this.name = 'KeyMismatchError';
  }
}

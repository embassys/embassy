/**
 * The SHA-256 digests the server keeps or passes on instead of a token: an
 * invite's (and a credential the limiter is told of) in base64url, and a
 * phone session's, which names the push devices it registered, in hex. The
 * two encodings are stored, so each stays as it is.
 */
import { b64url } from '@embassys/core';

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** SHA-256 of a token, in base64url: an invite's stored hash, or a credential for the limiter. */
export async function tokenHash(token: string): Promise<string> {
  return b64url(await sha256(token));
}

/** SHA-256 of a phone session's token, in hex, which names the devices it registered. */
export async function sessionHash(token: string): Promise<string> {
  return Array.from(await sha256(token), (b) => b.toString(16).padStart(2, '0')).join('');
}

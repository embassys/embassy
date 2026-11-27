/**
 * A person's secret: their root key written out (D198). 30 random
 * characters from Crockford's base32 (150 bits) and 2 check characters,
 * shown in eight groups of four: `ABCD-EFGH-…`. Reading one forgives case,
 * spaces and dashes, and the letters people mistake for digits (O for 0, I
 * and L for 1); the check characters catch a typo before anything is tried.
 */
import { encoder, KeyFormatError } from './bytes.ts';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RANDOM_CHARS = 30;
const CHECK_CHARS = 2;
export const SECRET_LENGTH = RANDOM_CHARS + CHECK_CHARS;

/** A secret, as its 32 characters without separators. */
export type Secret = string & { readonly secret: unique symbol };

async function check(body: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(`embassy secret v1\n${body}`)),
  );
  // The first 10 bits, as two characters.
  const bits = (digest[0]! << 2) | (digest[1]! >> 6);
  return ALPHABET[bits >> 5]! + ALPHABET[bits & 31]!;
}

/** A new secret, made from the platform's random numbers. */
export async function makeSecret(): Promise<Secret> {
  const values = crypto.getRandomValues(new Uint8Array(RANDOM_CHARS));
  const body = Array.from(values, (value) => ALPHABET[value & 31]).join('');
  return (body + (await check(body))) as Secret;
}

/** The secret as it is shown: eight groups of four, joined by dashes. */
export function formatSecret(secret: Secret): string {
  return secret.match(/.{4}/g)!.join('-');
}

/**
 * A secret as someone typed or scanned it. Throws `KeyFormatError` when it
 * has the wrong length or characters, or its check characters do not match.
 */
export async function parseSecret(typed: string): Promise<Secret> {
  const clean = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== SECRET_LENGTH)
    throw new KeyFormatError(`a secret has ${SECRET_LENGTH} characters`);
  if (!/^[0-9A-HJKMNP-TV-Z]*$/.test(clean))
    throw new KeyFormatError('a secret has only letters and digits');
  const body = clean.slice(0, RANDOM_CHARS);
  if ((await check(body)) !== clean.slice(RANDOM_CHARS))
    throw new KeyFormatError('this secret has a typo');
  return clean as Secret;
}

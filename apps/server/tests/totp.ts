// The code an authenticator app shows, for the tests of two-step sign-in (D192).

/** RFC 6238's code for the secret in an `otpauth://` address, `step` periods from now. */
export async function totp(uri: string, step = 0): Promise<string> {
  const encoded = new URL(uri).searchParams.get('secret')!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of encoded.replace(/=+$/, ''))
    bits += alphabet.indexOf(char.toUpperCase()).toString(2).padStart(5, '0');
  const key = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(Date.now() / 30_000) + step));
  const hmac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']),
      counter.buffer,
    ),
  );
  const offset = hmac[19]! & 0xf;
  const value = new DataView(hmac.buffer).getUint32(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

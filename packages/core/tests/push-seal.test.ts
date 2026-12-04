import { describe, expect, test } from 'vite-plus/test';
import {
  generatePushKeyV2,
  openPush,
  openPushV2,
  PUSH_V2_MAGIC,
  PUSH_V2_PUBLIC_KEY_BYTES,
  SealError,
  sealPush,
  validatePushKey,
} from '../src/push-seal.ts';
import { b64url, fromB64url } from '../src/vault.ts';

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const text = new TextEncoder();

/** A P-256 key pair from its private scalar and uncompressed public point, both base64url. */
async function pair(d: string, publicKey: string): Promise<CryptoKeyPair> {
  const point = fromB64url(publicKey);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: b64url(point.slice(1, 33)),
    y: b64url(point.slice(33)),
  };
  return {
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d }, ECDH, true, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('jwk', jwk, ECDH, true, []),
  };
}

async function device() {
  const keys = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair;
  const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  const authSecret = b64url(crypto.getRandomValues(new Uint8Array(16)));
  return { keys, publicKey, authSecret };
}

describe('sealing a notification to a phone', () => {
  test('matches the example in RFC 8291 appendix A, byte for byte', async () => {
    const sealed =
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocIn' +
      'mYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWG' +
      'NWQexSgSxsj_Qulcy4a-fN';
    const senderPublic = b64url(fromB64url(sealed).slice(21, 86));
    const receiverPublic =
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
    const auth = 'BTBZMqHH6r4Tts7J_aSIgg';
    const message = text.encode('When I grow up, I want to be a watermelon');
    const out = await sealPush(message, receiverPublic, auth, {
      ephemeral: await pair('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', senderPublic),
      salt: fromB64url('DGv6ra1nlYgDCS1FRnbzlw'),
    });
    expect(b64url(out)).toBe(sealed);
    const receiver = await pair('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94', receiverPublic);
    expect(await openPush(out, receiver, auth)).toEqual(message);
  });

  test('uses fresh keys each time, and only that phone opens it', async () => {
    const phone = await device();
    const first = await sealPush(text.encode('hello'), phone.publicKey, phone.authSecret);
    const second = await sealPush(text.encode('hello'), phone.publicKey, phone.authSecret);
    expect(b64url(first)).not.toBe(b64url(second));
    expect(new TextDecoder().decode(await openPush(first, phone.keys, phone.authSecret))).toBe(
      'hello',
    );
    const other = await device();
    await expect(openPush(first, other.keys, phone.authSecret)).rejects.toThrow();
    await expect(openPush(first, phone.keys, other.authSecret)).rejects.toThrow();
  });

  test('refuses key material it cannot use, and a message too large for one record', async () => {
    const phone = await device();
    const hello = text.encode('hello');
    await expect(sealPush(hello, 'AAAA', phone.authSecret)).rejects.toThrow(SealError);
    await expect(sealPush(hello, phone.publicKey, 'AAAA')).rejects.toThrow(SealError);
    const offCurve = b64url(Uint8Array.of(4, ...new Uint8Array(64).fill(1)));
    await expect(sealPush(hello, offCurve, phone.authSecret)).rejects.toThrow(SealError);
    await expect(sealPush(new Uint8Array(4080), phone.publicKey, phone.authSecret)).rejects.toThrow(
      'too large',
    );
  });

  test('seals and opens v2 hybrid X25519 + ML-KEM-768 notifications with AES-256-GCM', async () => {
    const phone = await generatePushKeyV2();
    expect(fromB64url(phone.publicKey).length).toBe(PUSH_V2_PUBLIC_KEY_BYTES);
    expect(await validatePushKey(phone.publicKey, phone.authSecret)).toBe(true);

    const payload = text.encode(
      JSON.stringify({ id: 'n-1', kind: 'request', body: 'Approve calendar read' }),
    );
    const first = await sealPush(payload, phone.publicKey, phone.authSecret);
    const second = await sealPush(payload, phone.publicKey, phone.authSecret);
    expect(first.slice(0, 4)).toEqual(PUSH_V2_MAGIC);
    expect(b64url(first)).not.toBe(b64url(second));
    // Total sealed binary stays well below central relay and APNs/FCM limits.
    expect(first.length).toBe(4 + 16 + 32 + 1088 + payload.length + 16);
    expect(await openPushV2(first, phone)).toEqual(payload);

    // Tampering with header AAD (salt / ephemeral key / ML-KEM ciphertext) or body fails authentication.
    const tamperedHeader = new Uint8Array(first);
    tamperedHeader[6] = tamperedHeader[6]! ^ 0xff;
    await expect(openPushV2(tamperedHeader, phone)).rejects.toThrow();
    const tamperedBody = new Uint8Array(first);
    tamperedBody[tamperedBody.length - 1] = tamperedBody[tamperedBody.length - 1]! ^ 0x01;
    await expect(openPushV2(tamperedBody, phone)).rejects.toThrow();

    // Wrong recipient key or wrong auth secret cannot decrypt.
    const other = await generatePushKeyV2();
    await expect(openPushV2(first, other)).rejects.toThrow();
    await expect(openPushV2(first, { ...phone, authSecret: other.authSecret })).rejects.toThrow();

    // Plaintext exceeding v2 APNs/FCM budget is rejected.
    await expect(sealPush(new Uint8Array(1701), phone.publicKey, phone.authSecret)).rejects.toThrow(
      'too large',
    );
  });
});

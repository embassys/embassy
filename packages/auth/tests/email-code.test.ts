import { describe, expect, test } from 'vite-plus/test';
import {
  checksEmailCode,
  EMAIL_CODE_ALPHABET,
  EMAIL_CODE_LENGTH,
  emailCode,
  normalizeEmailCode,
} from '../src/email-sign-in.ts';

/** A random source that hands out `bytes` in order, then zeros. */
function scripted(bytes: number[]) {
  let at = 0;
  return (into: Uint8Array) => {
    for (let i = 0; i < into.length; i++) into[i] = bytes[at++] ?? 0;
    return into;
  };
}

describe('emailed codes (D226)', () => {
  test('use 31 characters, none read as another', () => {
    expect(EMAIL_CODE_ALPHABET).toHaveLength(31);
    expect(new Set(EMAIL_CODE_ALPHABET).size).toBe(31);
    for (const confusable of '01OIL') expect(EMAIL_CODE_ALPHABET).not.toContain(confusable);
  });

  test('are eight characters of the alphabet, always with a letter and a digit', () => {
    const shape = new RegExp(`^[${EMAIL_CODE_ALPHABET}]{${EMAIL_CODE_LENGTH}}$`);
    for (let i = 0; i < 5000; i++) {
      const code = emailCode();
      expect(code).toMatch(shape);
      expect(code).toMatch(/[0-9]/);
      expect(code).toMatch(/[A-Z]/);
    }
  });

  test('vary, and use every character about as often', () => {
    const codes = Array.from({ length: 4000 }, () => emailCode());
    expect(new Set(codes).size).toBe(codes.length);
    const counts = new Map<string, number>();
    for (const code of codes) for (const c of code) counts.set(c, (counts.get(c) ?? 0) + 1);
    expect(counts.size).toBe(31);
    // 32,000 characters: about 1,000 of each letter and 1,135 of each digit,
    // which are fewer and of which a code needs one. Far from those is a bias.
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(800);
      expect(count).toBeLessThan(1300);
    }
  });

  test('draw a byte again rather than take it modulo the alphabet', () => {
    // 248 and over would favour the first eight characters; they are skipped.
    const code = emailCode(scripted([255, 248, 0, 8, 1, 9, 2, 10, 3, 11]));
    expect(code).toBe('2A3B4C5D');
  });

  test('draw a code again whole when it has no letter or no digit', () => {
    const digitsOnly = [0, 1, 2, 3, 4, 5, 6, 7];
    const lettersOnly = [8, 9, 10, 11, 12, 13, 14, 15];
    const mixed = [0, 8, 1, 9, 2, 10, 3, 11];
    const pad = (bytes: number[]) => [...bytes, ...Array(8).fill(255)];
    expect(emailCode(scripted([...pad(digitsOnly), ...pad(lettersOnly), ...pad(mixed)]))).toBe(
      '2A3B4C5D',
    );
  });

  test('are taken in any case, with spaces and dashes left out', () => {
    expect(normalizeEmailCode('7kq4-m2xa')).toBe('7KQ4M2XA');
    expect(normalizeEmailCode(' 7KQ4 M2XA\n')).toBe('7KQ4M2XA');
    expect(normalizeEmailCode('7KQ4–M2XA')).toBe('7KQ4M2XA');
    // An authenticator app's code is not an emailed one, and stays as it is.
    expect(normalizeEmailCode('123456')).toBe('123456');
  });

  test('are put that way only on the paths that check an emailed code', () => {
    expect(checksEmailCode('/sign-in/email-otp')).toBe(true);
    expect(checksEmailCode('/email-otp/verify-email')).toBe(true);
    expect(checksEmailCode('/email-otp/reset-password')).toBe(true);
    expect(checksEmailCode('/email-otp/check-verification-otp')).toBe(true);
    expect(checksEmailCode('/two-factor/verify-totp')).toBe(false);
    expect(checksEmailCode('/two-factor/verify-backup-code')).toBe(false);
  });
});

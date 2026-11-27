/**
 * Signing in and signing up by email (D191): an eight-character code of
 * letters and digits (D226) sent to the address, which signs in, confirms the address of an account made with a
 * password, or sets a new password; and, when the server lets anyone join,
 * accounts made with a code or with a password. Better Auth's email OTP
 * plugin does the work: codes are kept hashed, last 10 minutes and take
 * three tries, and a code that proves an address strips an unconfirmed
 * account of the password and sessions someone else may have given it.
 */
import { emailOTP } from 'better-auth/plugins';

/** How long a code works, in seconds. */
export const EMAIL_CODE_SECONDS = 10 * 60;
/** Wrong tries one code takes before it stops working. */
const EMAIL_CODE_TRIES = 3;

/**
 * What an emailed code is made of (D226): digits and capital letters, without
 * those read as one another (0 and O, 1, I and L). 31 characters.
 */
export const EMAIL_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/** How many characters an emailed code has (D226). */
export const EMAIL_CODE_LENGTH = 8;
const DIGIT = /[0-9]/;
const LETTER = /[A-Z]/;

/**
 * A new emailed code (D226): `EMAIL_CODE_LENGTH` characters of
 * `EMAIL_CODE_ALPHABET`, each drawn from the platform's CSPRNG by rejection
 * sampling (a byte at or over the largest multiple of 31 is drawn again, so
 * no character is likelier than another), with at least one letter and one
 * digit. A code without both is drawn again whole, so every code that has
 * both is equally likely: about 7.7 × 10^11 of them (some 39 bits).
 */
export function emailCode(
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
  const size = EMAIL_CODE_ALPHABET.length;
  const limit = 256 - (256 % size);
  for (;;) {
    let code = '';
    while (code.length < EMAIL_CODE_LENGTH) {
      for (const byte of random(new Uint8Array(EMAIL_CODE_LENGTH * 2))) {
        if (byte >= limit) continue;
        code += EMAIL_CODE_ALPHABET[byte % size];
        if (code.length === EMAIL_CODE_LENGTH) break;
      }
    }
    if (DIGIT.test(code) && LETTER.test(code)) return code;
  }
}

/**
 * A code as someone typed or pasted it, as it was sent (D226): in capitals,
 * without spaces or dashes. Better Auth compares codes exactly, so the
 * server puts every code it is given this way first.
 */
export function normalizeEmailCode(typed: string): string {
  return typed.replace(/[\s\-\u2010-\u2015\u2212]+/g, '').toUpperCase();
}

/** Better Auth's paths that check an emailed code, which `normalizeEmailCode` first. */
export function checksEmailCode(path: string): boolean {
  return path === '/sign-in/email-otp' || path.startsWith('/email-otp/');
}

/** Why a code is sent: to sign in, to confirm a new account's address, or to choose a new password. */
export type EmailCodePurpose = 'sign-in' | 'verify' | 'reset';

/** Sign-in by email as the server offers it; needs someone who sends email. */
export interface EmailSignIn {
  /** People can sign in with a code sent to their address. */
  codes: boolean;
  /**
   * Anyone may make an account with their address (D191): with a code, when
   * codes are on, or with a password, when passwords are, once they confirm
   * the address with a code.
   */
  signUp: boolean;
  /** Sends a code. Called for any address asked; the server decides whether to send. */
  sendCode(to: string, code: string, purpose: EmailCodePurpose): Promise<void>;
  /** Tells an address that signed up again that it already has an account. */
  sendAlreadyJoined(to: string): Promise<void>;
}

/** How a new account is being made at sign-in, for `beforeSignUp`. */
export type SignUpMethod = 'password' | 'code' | 'oidc' | 'google' | 'apple';

/**
 * Asked before an account is made at sign-in without an invite (D191): the
 * address (trimmed, in lower case), how, and the request. A message refuses
 * it and is shown to the person; null lets it through.
 */
export type BeforeSignUp = (input: {
  email: string;
  method: SignUpMethod;
  request: Request | undefined;
}) => Promise<string | null>;

/**
 * Asked about each password someone chooses on a sign-in page: at sign-up,
 * changing it and resetting it. A message refuses it; null lets it through.
 */
export type CheckPassword = (password: string) => Promise<string | null>;

/** Better Auth's names for the purposes. */
const PURPOSE = {
  'sign-in': 'sign-in',
  'email-verification': 'verify',
  'forget-password': 'reset',
} as const;

/** Better Auth's email OTP plugin, set up for the server. */
export function emailCodePlugin(email: EmailSignIn) {
  return emailOTP({
    otpLength: EMAIL_CODE_LENGTH,
    // Letters and digits, never digits alone (D226).
    generateOTP: () => emailCode(),
    expiresIn: EMAIL_CODE_SECONDS,
    allowedAttempts: EMAIL_CODE_TRIES,
    // Only a hash is stored, so the database alone opens nothing.
    storeOTP: 'hashed',
    // A code is made only for an account that exists, unless anyone may join.
    disableSignUp: !email.signUp,
    // A password account confirms its address with a code too, not a link.
    overrideDefaultEmailVerification: true,
    sendVerificationOTP: ({ email: to, otp, type }) => {
      const purpose = PURPOSE[type as keyof typeof PURPOSE];
      return purpose ? email.sendCode(to, otp, purpose) : Promise.resolve();
    },
  });
}

/**
 * Better Auth's paths for codes, and which settings each needs (D191).
 * Anything else the plugin answers is refused.
 */
export function emailPathRefusal(
  path: string,
  body: unknown,
  settings: { email: EmailSignIn | undefined; passwords: boolean },
): string | null {
  const { email, passwords } = settings;
  const type = (body as { type?: unknown } | undefined)?.type;
  switch (path) {
    case '/email-otp/send-verification-otp':
      if (type === 'sign-in') return email?.codes ? null : 'Sign-in by email code is off here.';
      if (type === 'email-verification')
        return email?.signUp && passwords ? null : 'Sign-up with a password is off here.';
      if (type === 'forget-password')
        return email?.codes && passwords ? null : 'Resetting a password by email is off here.';
      return 'Unknown kind of code.';
    case '/sign-in/email-otp':
      return email?.codes ? null : 'Sign-in by email code is off here.';
    case '/email-otp/verify-email':
      return email?.signUp && passwords ? null : 'Sign-up with a password is off here.';
    case '/email-otp/request-password-reset':
    case '/email-otp/reset-password':
      return email?.codes && passwords ? null : 'Resetting a password by email is off here.';
    default:
      // Changing an address, checking a code without using it, the old reset path.
      return path.startsWith('/email-otp/') || path === '/forget-password/email-otp'
        ? 'Not available.'
        : null;
  }
}

/** The new password a request to one of Better Auth's paths chooses, if it does. */
export function chosenPassword(path: string, body: unknown): string | null {
  const fields = (body ?? {}) as Record<string, unknown>;
  const value =
    path === '/sign-up/email' || path === '/email-otp/reset-password'
      ? fields.password
      : path === '/change-password' || path === '/reset-password'
        ? fields.newPassword
        : undefined;
  return typeof value === 'string' ? value : null;
}

/** The Have I Been Pwned range API; only the first five characters of a password's SHA-1 go to it. */
export const PWNED_RANGE_URL = 'https://api.pwnedpasswords.com/range/';

/**
 * A `CheckPassword` that refuses a password found in breaches, by the Have I
 * Been Pwned range API (k-anonymity: only five characters of its SHA-1 hash
 * leave the server). When the API does not answer within three seconds, the
 * password is let through and `onUnavailable` is told, so an outage there
 * never stops anyone choosing a password.
 */
export function breachedPasswordCheck(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  onUnavailable: (message: string) => void = () => {},
): CheckPassword {
  return async (password) => {
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password)),
    );
    const hash = [...digest]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
    try {
      const response = await fetch(`${PWNED_RANGE_URL}${hash.slice(0, 5)}`, {
        headers: { 'Add-Padding': 'true' },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const suffix = `${hash.slice(5)}:`;
      for (const line of (await response.text()).split(/\r?\n/)) {
        if (!line.toUpperCase().startsWith(suffix)) continue;
        if (Number(line.slice(suffix.length)) > 0)
          return 'This password appears in known data breaches. Choose another one.';
      }
      return null;
    } catch (failure) {
      onUnavailable(failure instanceof Error ? failure.message : String(failure));
      return null;
    }
  };
}

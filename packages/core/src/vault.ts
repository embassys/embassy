/**
 * Seals secrets before they reach the database (AES-256-GCM): provider
 * tokens, and the secrets in the admin's settings.
 *
 * The server's vault key comes from its data key, which only the deploy secret
 * unwraps (see `./keyring.ts`), so a database dump alone does not reveal
 * them. Each value is bound to its place by additional data, so a sealed token
 * copied to another connection does not open.
 *
 * Core seals through boxes (`vault.box`): one per purpose in `./sealed.ts`,
 * which says the additional data each is bound to, and a schema every opened
 * value is checked against.
 */
import type * as z from 'zod';

const VERSION = 'v1';

export function b64url(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let text = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(clean + '='.repeat((4 - (clean.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One kind of sealed value: what it is bound to, and how it is written. */
export interface SealPurpose<Binding> {
  /** Names it in errors and the registry. */
  name: string;
  /** The additional data, exactly as values already stored were sealed with. */
  aad(binding: Binding): string;
  /** A plain string, sealed as it is (tokens, keys) rather than as JSON. */
  text?: boolean;
}

/** Why a sealed value did not open. */
export class SealedValueError extends Error {
  /**
   * `unreadable`: not a sealed value; `forged`: edited, sealed by another key
   * or bound to something else; `shape`: it opened, but is not what the
   * purpose holds.
   */
  readonly problem: 'unreadable' | 'forged' | 'shape';

  constructor(purpose: string, problem: 'unreadable' | 'forged' | 'shape') {
    super(`a sealed ${purpose} that does not open (${problem})`);
    this.name = 'SealedValueError';
    this.problem = problem;
  }
}

/** Seals and opens the values of one purpose, checked against their schema. */
export interface Box<Value, Binding> {
  seal(value: Value, binding: Binding): Promise<string>;
  /** The value, checked; `SealedValueError` when it does not open as this purpose's. */
  open(sealed: string, binding: Binding): Promise<Value>;
}

export class Vault {
  private readonly key: CryptoKey;

  private constructor(key: CryptoKey) {
    this.key = key;
  }

  /** Imports a 32-byte key written as base64url. */
  static async fromKey(text: string): Promise<Vault> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = fromB64url(text.trim());
    } catch {
      throw new Error('a vault key must be base64url');
    }
    return Vault.fromBytes(raw);
  }

  static async fromBytes(raw: Uint8Array<ArrayBuffer>): Promise<Vault> {
    if (raw.length !== 32) throw new Error('a vault key must be 32 bytes');
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return new Vault(key);
  }

  /** A new random key, as `fromKey` expects it. */
  static generateKey(): string {
    return b64url(crypto.getRandomValues(new Uint8Array(32)));
  }

  async seal(plaintext: string, context: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
      this.key,
      encoder.encode(plaintext),
    );
    return `${VERSION}.${b64url(iv)}.${b64url(new Uint8Array(sealed))}`;
  }

  /** A box for one purpose's values (`./sealed.ts`), each checked against `schema` as it opens. */
  box<Value, Binding>(
    purpose: SealPurpose<Binding>,
    schema: z.ZodType<Value>,
  ): Box<Value, Binding> {
    return {
      seal: async (value, binding) => {
        const checked = schema.parse(value);
        return this.seal(
          purpose.text ? String(checked) : JSON.stringify(checked),
          purpose.aad(binding),
        );
      },
      open: async (sealed, binding) => {
        let text: string;
        try {
          text = await this.open(sealed, purpose.aad(binding));
        } catch (error) {
          // The authentication tag failed: edited, another key's, or bound elsewhere.
          const forged = (error as { name?: unknown } | null)?.name === 'OperationError';
          throw new SealedValueError(purpose.name, forged ? 'forged' : 'unreadable');
        }
        let value: unknown = text;
        if (!purpose.text)
          try {
            value = JSON.parse(text);
          } catch {
            throw new SealedValueError(purpose.name, 'shape');
          }
        const checked = schema.safeParse(value);
        if (!checked.success) throw new SealedValueError(purpose.name, 'shape');
        return checked.data;
      },
    };
  }

  async open(sealed: string, context: string): Promise<string> {
    const [version, iv, data] = sealed.split('.');
    if (version !== VERSION || !iv || !data) throw new Error('not a sealed value');
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(iv), additionalData: encoder.encode(context) },
      this.key,
      fromB64url(data),
    );
    return decoder.decode(plain);
  }

  /** Seals raw bytes as `[0x01][12-byte IV][AES-256-GCM ciphertext+tag]`, bound to `context`. */
  async sealBytes(
    plaintext: Uint8Array<ArrayBuffer>,
    context: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
        this.key,
        plaintext,
      ),
    );
    const out = new Uint8Array(1 + iv.byteLength + cipher.byteLength);
    out[0] = 1;
    out.set(iv, 1);
    out.set(cipher, 1 + iv.byteLength);
    return out;
  }

  /** Opens raw bytes sealed by `sealBytes`, checking the authentication tag against `context`. */
  async openBytes(
    sealed: Uint8Array<ArrayBuffer>,
    context: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (sealed.byteLength < 1 + 12 + 16 || sealed[0] !== 1) throw new Error('not sealed bytes');
    const iv = sealed.subarray(1, 13);
    const data = sealed.subarray(13);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
      this.key,
      data,
    );
    return new Uint8Array(plain);
  }
}

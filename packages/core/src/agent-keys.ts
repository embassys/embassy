/**
 * Assistants' key pairs (D198). Each time an assistant signs in, the server
 * makes an X25519 key pair for it, keeps only the public half and puts the
 * private half, sealed, into the tokens it issues (`@embassys/auth`'s
 * `agentKeyTokens`): the access token's `agent_key` claim and the tail of
 * the refresh token. A refresh carries the
 * same key into the new tokens, so the key lasts as long as that sign-in.
 *
 * Neither token is stored where the key could be read: access tokens are
 * signed JWTs the server keeps no copy of, and refresh tokens are kept as a
 * hash. So a copy of the database and the deploy secret together hold no
 * assistant's private key; only a call that carries the token does. What a
 * person's device locks to an assistant's public key (`./keys` later) opens
 * only during that assistant's own calls.
 */
import type { AgentKey, AgentKeyStore, Id } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import * as z from 'zod';
import { SEALED } from './sealed.ts';
import { b64url, fromB64url, SealedValueError, type Box, type Vault } from './vault.ts';

const KEY_BYTES = 32;
/** What comes before a raw X25519 private key in its PKCS #8 form (RFC 8410). */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const X25519 = { name: 'X25519' } as const;
/** What a child key for another server is derived with (D204), with the server's name as its info. */
const CHILD_SALT = 'embassy child key v1';

const carried = z.object({
  id: z.string().transform((id) => idOf('agentKey', id)),
  key: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine((key) => fromB64url(key).length === KEY_BYTES),
});
type Carried = z.infer<typeof carried>;

/** Whose an assistant's key is: the person who let it in, and the assistant. */
export interface AgentKeyOwner {
  userId: Id<'user'>;
  clientId: string;
}

/** An assistant's key, opened from its token during one of its calls. */
export interface OpenedAgentKey {
  id: Id<'agentKey'>;
  publicKey: string;
  privateKey: CryptoKey;
}

export interface AgentKeysOptions {
  store: AgentKeyStore;
  vault: Vault;
  now?: () => Date;
}

export class AgentKeys {
  private readonly options: AgentKeysOptions;
  private readonly box: Box<Carried, AgentKeyOwner>;

  constructor(options: AgentKeysOptions) {
    this.options = options;
    this.box = options.vault.box(SEALED.agentKey, carried);
  }

  /**
   * The sealed key to put in the tokens being issued to `owner`. `previous`
   * is what the tokens being refreshed carried: when it opens for the same
   * person and assistant and its key is still kept, the same key goes on;
   * otherwise (a new sign-in, or a token from before D198) a new pair is made.
   */
  async issue(owner: AgentKeyOwner, previous: string | null): Promise<string> {
    const kept = previous ? await this.carry(previous, owner) : null;
    if (kept) return previous!;
    const raw = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    const publicKey = await publicKeyOf(raw);
    const row = await this.options.store.add({ ...owner, publicKey });
    return this.box.seal({ id: row.id, key: b64url(raw) }, owner);
  }

  /** The key a token carries, or null when it carries none that opens for `owner`. */
  async open(sealed: string, owner: AgentKeyOwner): Promise<OpenedAgentKey | null> {
    const value = await this.read(sealed, owner);
    if (!value) return null;
    const row = await this.options.store.get(value.id);
    if (!matches(row, owner)) return null;
    const raw = fromB64url(value.key);
    // A key that does not match its public half was not made here.
    if ((await publicKeyOf(raw)) !== row.publicKey) return null;
    return { id: row.id, publicKey: row.publicKey, privateKey: await privateKeyOf(raw, false) };
  }

  /**
   * The assistant's child key for another server (D204): an X25519 private
   * key, as unpadded base64url, derived from the key its token carries and
   * the server's name, so it differs on every server and opens nothing
   * anywhere else. It is sent to that server with each call and kept by
   * nobody; null when the token carries no key that opens for `owner`.
   */
  async child(sealed: string, owner: AgentKeyOwner, server: string): Promise<string | null> {
    const value = await this.read(sealed, owner);
    if (!value) return null;
    const row = await this.options.store.get(value.id);
    if (!matches(row, owner)) return null;
    const material = await crypto.subtle.importKey('raw', fromB64url(value.key), 'HKDF', false, [
      'deriveBits',
    ]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new TextEncoder().encode(CHILD_SALT),
        info: new TextEncoder().encode(server),
      },
      material,
      KEY_BYTES * 8,
    );
    return b64url(new Uint8Array(bits));
  }

  /**
   * The sealed key, as a token carries it, for a child key another server
   * sent with its assistant's call (D204): its public half is kept for the
   * assistant's stand-in here the first time, so a device can lock accounts
   * to it, and only the public half. Null when it is not a key.
   */
  async adopt(owner: AgentKeyOwner, privateKey: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey) || fromB64url(privateKey).length !== KEY_BYTES)
      return null;
    const publicKey = await publicKeyOf(fromB64url(privateKey));
    const at = (this.options.now ?? (() => new Date()))();
    let row = (await this.options.store.list(owner.userId, owner.clientId)).find(
      (key) => key.publicKey === publicKey,
    );
    if (row) await this.options.store.used(row.id, at);
    else row = await this.options.store.add({ ...owner, publicKey });
    return this.box.seal({ id: row.id, key: privateKey }, owner);
  }

  private async carry(sealed: string, owner: AgentKeyOwner): Promise<boolean> {
    const value = await this.read(sealed, owner);
    if (!value) return false;
    const row = await this.options.store.get(value.id);
    if (!matches(row, owner)) return false;
    await this.options.store.used(row.id, (this.options.now ?? (() => new Date()))());
    return true;
  }

  private async read(sealed: string, owner: AgentKeyOwner): Promise<Carried | null> {
    try {
      return await this.box.open(sealed, owner);
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
  }
}

function matches(row: AgentKey | null, owner: AgentKeyOwner): row is AgentKey {
  return row !== null && row.userId === owner.userId && row.clientId === owner.clientId;
}

async function privateKeyOf(raw: Uint8Array, extractable: boolean): Promise<CryptoKey> {
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + raw.length);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(raw, PKCS8_PREFIX.length);
  return crypto.subtle.importKey('pkcs8', pkcs8, X25519, extractable, ['deriveBits']);
}

/** The base64url public half of a raw X25519 private key. */
async function publicKeyOf(raw: Uint8Array): Promise<string> {
  const jwk = await crypto.subtle.exportKey('jwk', await privateKeyOf(raw, true));
  return jwk.x!;
}

/**
 * Asking the owner's own devices, with answers nobody holding the database
 * can read (D19, `docs/sensitive-data.md`).
 *
 * Each ask gets an X25519 key pair. The ask stores only the public key; the
 * private key goes to the assistant inside a handle (its `request_id`) and is
 * held here only in memory during a call. The device posts its answer in
 * plain JSON, and the server encrypts it to the public key as it arrives, so
 * only a call that brings the handle back can read it. A run waits a few
 * seconds for the answer; when none came, it comes to `DeviceWaiting` with the
 * handle (not a failure), and following it later returns the same answer,
 * never a new one.
 */
import { idOf, type DeviceAsk, type DeviceAskStore, type Id } from '@embassys/storage';
import { backoffMs, pollingDecisions, type Decisions, type MayHold } from './decisions.ts';
import { AccessError } from './errors.ts';
import { b64url, fromB64url } from './vault.ts';

/** How long an ask can be answered, and its encrypted answer read. */
export const DEVICE_ASK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a run waits for the device before returning waiting. */
const WAIT_MS = 20_000;
/** The most open asks a device is given at once, newest first. */
export const OPEN_ASKS = 10;

const HANDLE_VERSION = 1;
const SEAL_VERSION_V1 = 1;
const SEAL_VERSION_V2 = 2;
const UUID_BYTES = 16;
const KEY_BYTES = 32;
const MLKEM768_PUB_BYTES = 1184;
const MLKEM768_SEED_BYTES = 64;
const MLKEM768_CT_BYTES = 1088;
const HYBRID_PUB_BYTES = KEY_BYTES + MLKEM768_PUB_BYTES;
const CHECK_BYTES = 4;
const IV_BYTES = 12;
/** What comes before a raw X25519 private key in its PKCS #8 form (RFC 8410). */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const X25519 = { name: 'X25519' } as const;
const MLKEM768 = 'ML-KEM-768' as const;
const V2_KEY_SALT = new TextEncoder().encode('embassy device key v2');

/** Subset of the Modern Algorithms WebCrypto KEM interface (Node 24.7+, Workers). */
interface SubtleKem {
  importKey(
    format: 'raw-public' | 'raw-seed' | 'jwk',
    keyData: Uint8Array<ArrayBuffer> | JsonWebKey,
    algorithm: string,
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<CryptoKey>;
  exportKey(format: 'raw-public' | 'raw-seed', key: CryptoKey): Promise<ArrayBuffer>;
  exportKey(format: 'jwk', key: CryptoKey): Promise<JsonWebKey & { pub?: string }>;
  encapsulateBits(
    algorithm: string,
    encapsulationKey: CryptoKey,
  ): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>;
  decapsulateBits(
    algorithm: string,
    decapsulationKey: CryptoKey,
    ciphertext: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer>;
}

const subtleKem = crypto.subtle as unknown as Partial<SubtleKem>;

let mlKemSupported: Promise<boolean> | null = null;

/** Whether this runtime natively supports WebCrypto ML-KEM-768 encapsulation. */
export function supportsMlKem768(): Promise<boolean> {
  if (!mlKemSupported) {
    mlKemSupported = (async () => {
      if (
        typeof subtleKem.encapsulateBits !== 'function' ||
        typeof subtleKem.decapsulateBits !== 'function'
      )
        return false;
      try {
        const key = await subtleKem.importKey!(
          'raw-seed',
          new Uint8Array(MLKEM768_SEED_BYTES),
          MLKEM768,
          true,
          ['decapsulateBits'],
        );
        const jwk = await subtleKem.exportKey!('jwk', key);
        return typeof jwk.pub === 'string';
      } catch {
        return false;
      }
    })();
  }
  return mlKemSupported;
}

/** Bytes from base64url, or null when it is not base64url. */
function bytesOf(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  try {
    return fromB64url(value);
  } catch {
    return null;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function uuidBytes(id: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(id.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16));
}

function uuidText(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function checksum(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).slice(0, CHECK_BYTES);
}

/** Binds an answer to its ask, so it cannot be moved to another. */
function bound(
  ask: Pick<DeviceAsk, 'id' | 'ownerId' | 'connectionId'>,
  version: 1 | 2 = 1,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `embassy device answer v${version}\n${ask.id}\n${ask.ownerId}\n${ask.connectionId}`,
  );
}

async function hkdfBits(
  seed: Uint8Array,
  salt: Uint8Array<ArrayBuffer>,
  info: string,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(seed.length);
  copy.set(seed);
  const ikm = await crypto.subtle.importKey('raw', copy, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(info) },
      ikm,
      bytes * 8,
    ),
  );
}

async function deriveHybridKeys(seed: Uint8Array): Promise<{
  x25519Private: CryptoKey;
  x25519PublicRaw: Uint8Array<ArrayBuffer>;
  mlKemPrivate: CryptoKey;
  mlKemPublicRaw: Uint8Array<ArrayBuffer>;
}> {
  const [x25519Raw, mlKemSeed] = await Promise.all([
    hkdfBits(seed, V2_KEY_SALT, 'x25519', KEY_BYTES),
    hkdfBits(seed, V2_KEY_SALT, 'ml-kem-768', MLKEM768_SEED_BYTES),
  ]);
  const x25519Private = await privateKeyOf(x25519Raw);
  const x25519Jwk = await crypto.subtle.exportKey('jwk', x25519Private);
  const x25519PublicRaw = fromB64url(x25519Jwk.x!);
  const mlKemPrivate = await subtleKem.importKey!('raw-seed', mlKemSeed, MLKEM768, true, [
    'decapsulateBits',
  ]);
  const mlKemJwk = await subtleKem.exportKey!('jwk', mlKemPrivate);
  const mlKemPublicRaw = fromB64url(mlKemJwk.pub!);
  return { x25519Private, x25519PublicRaw, mlKemPrivate, mlKemPublicRaw };
}

async function aesKey(
  shared: ArrayBuffer | Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * A new key pair for one ask: the public key to store, and the 32-byte secret
 * for the handle. Uses hybrid X25519 + ML-KEM-768 when WebCrypto supports
 * ML-KEM-768 natively, falling back to X25519 otherwise.
 */
async function keyPair(): Promise<{ publicKey: string; privateKey: Uint8Array }> {
  if (await supportsMlKem768()) {
    const seed = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    const derived = await deriveHybridKeys(seed);
    return {
      publicKey: b64url(concat(derived.x25519PublicRaw, derived.mlKemPublicRaw)),
      privateKey: seed,
    };
  }
  const pair = (await crypto.subtle.generateKey(X25519, true, ['deriveBits'])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return { publicKey: b64url(publicKey), privateKey: pkcs8.slice(-KEY_BYTES) };
}

async function privateKeyOf(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', concat(PKCS8_PREFIX, raw), X25519, true, ['deriveBits']);
}

/**
 * Encrypts a device's answer to its ask's public key: hybrid X25519 + ML-KEM-768
 * (v2) when the ask holds a hybrid public key, or X25519 (v1) for a classical
 * ask key, with HKDF-SHA256 and AES-256-GCM bound to the ask.
 */
export async function sealAnswer(
  answer: unknown,
  ask: Pick<DeviceAsk, 'id' | 'ownerId' | 'connectionId' | 'publicKey'>,
): Promise<string> {
  const recipientRaw = bytesOf(ask.publicKey);
  if (!recipientRaw) throw new Error('bad ask public key');
  if (recipientRaw.length === HYBRID_PUB_BYTES) {
    const x25519PubRaw = recipientRaw.slice(0, KEY_BYTES);
    const mlKemPubRaw = recipientRaw.slice(KEY_BYTES);
    const [recipientX25519, recipientMlKem, ephemeral] = await Promise.all([
      crypto.subtle.importKey('raw', x25519PubRaw, X25519, false, []),
      subtleKem.importKey!('raw-public', mlKemPubRaw, MLKEM768, false, ['encapsulateBits']),
      crypto.subtle.generateKey(X25519, true, ['deriveBits']) as Promise<CryptoKeyPair>,
    ]);
    const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
    const [x25519Shared, mlKem] = await Promise.all([
      crypto.subtle.deriveBits(
        { name: 'X25519', public: recipientX25519 },
        ephemeral.privateKey,
        256,
      ),
      subtleKem.encapsulateBits!(MLKEM768, recipientMlKem),
    ]);
    const mlKemCt = new Uint8Array(mlKem.ciphertext);
    const shared = concat(new Uint8Array(x25519Shared), new Uint8Array(mlKem.sharedKey));
    const info = bound(ask, 2);
    const key = await aesKey(shared, concat(ephemeralRaw, mlKemCt, recipientRaw), info);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: info },
      key,
      new TextEncoder().encode(JSON.stringify(answer)),
    );
    return b64url(
      concat(Uint8Array.of(SEAL_VERSION_V2), ephemeralRaw, mlKemCt, iv, new Uint8Array(sealed)),
    );
  }
  if (recipientRaw.length !== KEY_BYTES) throw new Error('bad ask public key');
  const recipient = await crypto.subtle.importKey('raw', recipientRaw, X25519, false, []);
  const ephemeral = (await crypto.subtle.generateKey(X25519, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const shared = await crypto.subtle.deriveBits(
    { name: 'X25519', public: recipient },
    ephemeral.privateKey,
    256,
  );
  const info = bound(ask, 1);
  const key = await aesKey(shared, concat(ephemeralRaw, recipientRaw), info);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: info },
    key,
    new TextEncoder().encode(JSON.stringify(answer)),
  );
  return b64url(concat(Uint8Array.of(SEAL_VERSION_V1), ephemeralRaw, iv, new Uint8Array(sealed)));
}

/** Decrypts an answer with its ask's private key; null when it does not open. */
export async function openAnswer(
  sealed: string,
  ask: Pick<DeviceAsk, 'id' | 'ownerId' | 'connectionId' | 'publicKey'>,
  privateKey: Uint8Array,
): Promise<unknown> {
  const bytes = bytesOf(sealed);
  const recipientRaw = bytesOf(ask.publicKey);
  if (!bytes || !recipientRaw) return null;
  if (bytes[0] === SEAL_VERSION_V2) {
    if (recipientRaw.length !== HYBRID_PUB_BYTES) return null;
    const ctStart = 1 + KEY_BYTES;
    const ivStart = ctStart + MLKEM768_CT_BYTES;
    const bodyStart = ivStart + IV_BYTES;
    if (bytes.length <= bodyStart) return null;
    const ephemeralRaw = bytes.slice(1, ctStart);
    const mlKemCt = bytes.slice(ctStart, ivStart);
    const iv = bytes.slice(ivStart, bodyStart);
    try {
      const [ephemeral, derived] = await Promise.all([
        crypto.subtle.importKey('raw', ephemeralRaw, X25519, false, []),
        deriveHybridKeys(privateKey),
      ]);
      const [x25519Shared, mlKemShared] = await Promise.all([
        crypto.subtle.deriveBits({ name: 'X25519', public: ephemeral }, derived.x25519Private, 256),
        subtleKem.decapsulateBits!(MLKEM768, derived.mlKemPrivate, mlKemCt),
      ]);
      const shared = concat(new Uint8Array(x25519Shared), new Uint8Array(mlKemShared));
      const info = bound(ask, 2);
      const key = await aesKey(shared, concat(ephemeralRaw, mlKemCt, recipientRaw), info);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: info },
        key,
        bytes.slice(bodyStart),
      );
      return JSON.parse(new TextDecoder().decode(plain)) as unknown;
    } catch {
      return null;
    }
  }
  if (bytes[0] !== SEAL_VERSION_V1 || recipientRaw.length !== KEY_BYTES) return null;
  const ephemeralRaw = bytes.slice(1, 1 + KEY_BYTES);
  const iv = bytes.slice(1 + KEY_BYTES, 1 + KEY_BYTES + IV_BYTES);
  try {
    const ephemeral = await crypto.subtle.importKey('raw', ephemeralRaw, X25519, false, []);
    const shared = await crypto.subtle.deriveBits(
      { name: 'X25519', public: ephemeral },
      await privateKeyOf(privateKey),
      256,
    );
    const info = bound(ask, 1);
    const key = await aesKey(shared, concat(ephemeralRaw, recipientRaw), info);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: info },
      key,
      bytes.slice(1 + KEY_BYTES + IV_BYTES),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as unknown;
  } catch {
    return null;
  }
}

/**
 * The handle an assistant gets for an ask, as its `request_id`:
 * `base64url(version ‖ ask ID ‖ private key ‖ checksum)`, 71 characters. Never
 * stored or logged here.
 */
export async function askHandle(askId: Id<'deviceAsk'>, privateKey: Uint8Array): Promise<string> {
  const body = concat(Uint8Array.of(HANDLE_VERSION), uuidBytes(askId), privateKey);
  return b64url(concat(body, await checksum(body)));
}

/** The ask and private key a handle carries; null for anything that is not one. */
export async function readHandle(
  handle: string,
): Promise<{ askId: Id<'deviceAsk'>; privateKey: Uint8Array } | null> {
  const bytes = bytesOf(handle);
  const size = 1 + UUID_BYTES + KEY_BYTES;
  if (!bytes || bytes.length !== size + CHECK_BYTES || bytes[0] !== HANDLE_VERSION) return null;
  const body = bytes.slice(0, size);
  const check = await checksum(body);
  if (check.some((byte, i) => byte !== bytes[size + i])) return null;
  return {
    // The handle passed its checksum, so it is one this server made.
    askId: idOf('deviceAsk', uuidText(body.slice(1, 1 + UUID_BYTES))),
    privateKey: body.slice(1 + UUID_BYTES),
  };
}

/** Whether a private key is the one for this public key. */
async function matches(privateKey: Uint8Array, publicKey: string): Promise<boolean> {
  try {
    const raw = bytesOf(publicKey);
    if (!raw) return false;
    if (raw.length === HYBRID_PUB_BYTES) {
      const derived = await deriveHybridKeys(privateKey);
      return b64url(concat(derived.x25519PublicRaw, derived.mlKemPublicRaw)) === publicKey;
    }
    const jwk = await crypto.subtle.exportKey('jwk', await privateKeyOf(privateKey));
    return jwk.x === publicKey;
  } catch {
    return false;
  }
}

/** Who asks a device, for one run. */
export interface DeviceAskInput {
  ownerId: Id<'user'>;
  /** The device account. */
  connectionId: Id<'connection'>;
  capability: string;
  holderId: Id<'user'>;
  clientId: string;
  permissionId: Id<'permission'> | null;
  question: Record<string, unknown>;
  signal?: AbortSignal | undefined;
  /**
   * Withdraws the ask when the device has not answered within the wait, and
   * gives null, instead of returning waiting: for a change, or one account of
   * several.
   */
  withdrawIfLate?: boolean | undefined;
}

/** A device's answer, the question it answers, and the handle that reads it again. */
export interface DeviceAnswer {
  answer: Record<string, unknown>;
  question: Record<string, unknown>;
  handle: string;
}

/** The device has not answered yet: the call returns waiting, and `handle` follows it. */
export interface DeviceWaiting {
  waiting: true;
  handle: string;
}

export interface DevicesOptions {
  store: DeviceAskStore;
  now?: () => Date;
  /**
   * Wakes the device for a new ask with a silent push. Left out, the
   * device finds its asks when its app opens. Failures are logged.
   */
  wake?: (ask: DeviceAsk) => Promise<void>;
  /** How long a run waits for the answer; 20 seconds by default. */
  waitMs?: number;
  /**
   * Wakes a waiting run once the device answered (D135); left out, it checks
   * after 1, 2 and 4 seconds, then every 5.
   */
  decisions?: Decisions;
  /** Asked before a run waits; a refusal returns waiting at once. */
  mayHold?: MayHold;
}

export class Devices {
  private readonly options: DevicesOptions;

  constructor(options: DevicesOptions) {
    this.options = options;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  /**
   * Asks the device, and waits a few seconds for its answer: `DeviceWaiting`
   * if none came, or null with `withdrawIfLate`.
   */
  async ask(input: DeviceAskInput): Promise<DeviceAnswer | DeviceWaiting | null> {
    const { store, wake } = this.options;
    const { publicKey, privateKey } = await keyPair();
    const now = this.now();
    const ask = await store.add(
      {
        ownerId: input.ownerId,
        connectionId: input.connectionId,
        capability: input.capability,
        question: input.question,
        publicKey,
        holderId: input.holderId,
        clientId: input.clientId,
        permissionId: input.permissionId,
        expiresAt: new Date(now.getTime() + DEVICE_ASK_DAYS * DAY_MS),
      },
      now,
    );
    if (wake)
      await wake(ask).catch((failure: unknown) => {
        console.warn(
          'waking a device failed',
          failure instanceof Error ? failure.message : failure,
        );
      });
    const handle = await askHandle(ask.id, privateKey);
    const got = await this.await(ask, privateKey, handle, input.signal);
    if (!('waiting' in got) || !input.withdrawIfLate) return got;
    if (await store.withdraw(ask.id)) return null;
    // Answered just now, after all: that answer stands.
    const answered = await store.get(ask.id, this.now());
    return answered?.answer ? this.await(answered, privateKey, handle) : null;
  }

  /**
   * The answer to the ask a handle names, for the same assistant, device and
   * capability; waiting again when the device has not answered yet.
   */
  async follow(
    handle: string,
    input: Omit<DeviceAskInput, 'question' | 'permissionId' | 'withdrawIfLate'>,
  ): Promise<DeviceAnswer | DeviceWaiting> {
    const ask = await this.named(handle);
    if (
      !ask ||
      ask.ask.ownerId !== input.ownerId ||
      ask.ask.connectionId !== input.connectionId ||
      ask.ask.capability !== input.capability ||
      ask.ask.holderId !== input.holderId ||
      ask.ask.clientId !== input.clientId
    )
      throw new AccessError('not_found', 'no request of yours has that request_id');
    return this.await(ask.ask, ask.privateKey, handle, input.signal);
  }

  /** The ask a handle names, with its private key, when the key is that ask's; null otherwise. */
  async named(handle: string): Promise<{ ask: DeviceAsk; privateKey: Uint8Array } | null> {
    const read = await readHandle(handle);
    if (!read) return null;
    const ask = await this.options.store.get(read.askId, this.now());
    if (!ask || !(await matches(read.privateKey, ask.publicKey))) return null;
    return { ask, privateKey: read.privateKey };
  }

  /** The answer once the device gave it, waiting up to a few seconds; else waiting. */
  private async await(
    ask: DeviceAsk,
    privateKey: Uint8Array,
    handle: string,
    signal?: AbortSignal,
  ): Promise<DeviceAnswer | DeviceWaiting> {
    const { store, waitMs = WAIT_MS, decisions = pollingDecisions, mayHold } = this.options;
    const deadline = Date.now() + waitMs;
    let current: DeviceAsk | null = ask;
    for (let round = 0; ; round++) {
      if (current?.answer) {
        const answer = await openAnswer(current.answer, current, privateKey);
        if (!answer || typeof answer !== 'object')
          throw new AccessError('invalid_response', 'the answer does not open');
        return { answer: answer as Record<string, unknown>, question: current.question, handle };
      }
      if (!current) throw new AccessError('result_expired', 'device answers are kept for 7 days');
      if (Date.now() >= deadline || signal?.aborted) return { waiting: true, handle };
      if (
        round === 0 &&
        mayHold &&
        !(await mayHold({ userId: ask.holderId, clientId: ask.clientId }))
      )
        return { waiting: true, handle };
      await decisions.waitFor(ask.id, { pollMs: backoffMs(round), deadline, signal });
      current = await store.get(ask.id, this.now());
    }
  }

  /**
   * Stores a device's answer to one of its asks, encrypted to the ask's key
   * as it arrives; only the first answer counts. False when the ask is gone,
   * answered already or another device's.
   */
  async answer(
    key: { ownerId: Id<'user'>; connectionId: Id<'connection'>; askId: Id<'deviceAsk'> },
    answer: Record<string, unknown>,
  ): Promise<boolean> {
    const { store } = this.options;
    const now = this.now();
    const ask = await store.get(key.askId, now);
    if (
      !ask ||
      ask.answer !== null ||
      ask.ownerId !== key.ownerId ||
      ask.connectionId !== key.connectionId
    )
      return false;
    return store.answer(
      { id: ask.id, ownerId: key.ownerId, connectionId: key.connectionId },
      await sealAnswer(answer, ask),
      now,
    );
  }

  /** Deletes the asks made under a permission, and their answers, when it ends. */
  async forget(permissionId: Id<'permission'>): Promise<void> {
    await this.options.store.removePermission(permissionId);
  }

  /** A device's asks it has not answered, newest first. */
  open(key: { ownerId: Id<'user'>; connectionId: Id<'connection'> }): Promise<DeviceAsk[]> {
    return this.options.store.open(key, this.now(), OPEN_ASKS);
  }

  /** One of a device's unanswered asks, for it to read; null otherwise. */
  async get(key: {
    ownerId: Id<'user'>;
    connectionId: Id<'connection'>;
    askId: Id<'deviceAsk'>;
  }): Promise<DeviceAsk | null> {
    const ask = await this.options.store.get(key.askId, this.now());
    return ask &&
      ask.answer === null &&
      ask.ownerId === key.ownerId &&
      ask.connectionId === key.connectionId
      ? ask
      : null;
  }
}

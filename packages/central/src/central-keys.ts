/**
 * Calls from Embassys' central service to this tenant, and the keys that sign them.
 *
 * Central signs every call it makes to a tenant with the tenants' own profile
 * (`./signing.ts`), as the reserved name `embassys-central`. Its keys are not
 * in the directory: central publishes them at `/.well-known/embassys-central`,
 * each with the window in which it signs (`not_before` to `not_after`). A key
 * is published as `next` before it starts signing and stays published as
 * `retired` after it stops, so a cached copy already holds the key that comes
 * next. Central publishes and signs this way, so this must match it
 * (docs/compatibility.md).
 */
import { getJson, sharedGet, sharedSet, type Fetch, type SharedCache } from './directory.ts';
import type { Bytes } from './encoding.ts';
import { HandshakeError, origin } from './handshake.ts';
import { isFederationAlg, keyId, loadPublic } from './keys.ts';
import {
  MAX_AGE_SECONDS,
  MAX_SKEW_SECONDS,
  SignatureError,
  verify,
  type NonceCheck,
  type Signed,
} from './signing.ts';

/** The name central signs as; reserved, so no tenant can register it. */
export const CENTRAL_NAME = 'embassys-central';
export const CENTRAL_KEYS_PATH = '/.well-known/embassys-central';
export const CENTRAL_KEYS_TTL_SECONDS = 300;
export const CENTRAL_KEYS_REFRESH_SECONDS = 30;

/** One of central's public keys and the window in which it signs. */
export interface CentralKey {
  kid: string;
  publicKey: string;
  /** Seconds since the epoch. */
  notBefore: number;
  notAfter: number;
}

/**
 * Whether a signature made with `key` may be accepted at `now` (seconds). A
 * call signed just before the key retired may arrive up to a signature's
 * lifetime later, and clocks may disagree by the allowed skew.
 */
export function verifiesAt(key: CentralKey, now: number): boolean {
  return (
    key.notBefore - MAX_SKEW_SECONDS <= now &&
    now < key.notAfter + MAX_AGE_SECONDS + MAX_SKEW_SECONDS
  );
}

function instant(value: unknown): number {
  const text = typeof value === 'string' ? value : '';
  // A time without a zone is refused: it could be read in more than one zone.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) throw new Error('a time without a zone');
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) throw new Error('not a time');
  return ms / 1000;
}

/** Central's keys by `kid`, or HandshakeError when the document isn't central's. */
export async function parseCentralKeys(
  body: unknown,
  { issuer }: { issuer: string },
): Promise<Map<string, CentralKey>> {
  if (!body || typeof body !== 'object') throw new HandshakeError('not_central');
  const doc = body as Record<string, unknown>;
  if (doc.name !== CENTRAL_NAME) throw new HandshakeError('not_central');
  let stated: string;
  try {
    stated = origin(typeof doc.issuer === 'string' ? doc.issuer : '', { allowHttp: true });
  } catch {
    throw new HandshakeError('issuer_mismatch');
  }
  if (stated !== issuer) throw new HandshakeError('issuer_mismatch');
  const found = new Map<string, CentralKey>();
  for (const entry of Array.isArray(doc.keys) ? doc.keys : []) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (!isFederationAlg(e.alg)) continue;
    const publicKey = typeof e.public_key === 'string' ? e.public_key : '';
    let key: CentralKey;
    try {
      await loadPublic(publicKey, e.alg);
      key = {
        kid: await keyId(publicKey),
        publicKey,
        notBefore: instant(e.not_before),
        notAfter: instant(e.not_after),
      };
    } catch {
      throw new HandshakeError('key_invalid');
    }
    if (e.kid !== key.kid) throw new HandshakeError('key_id_mismatch');
    found.set(key.kid, key);
  }
  return found;
}

export interface CentralKeysOptions {
  fetch?: Fetch;
  /** Plain HTTP central, for local development only. */
  allowHttp?: boolean;
  /** Monotonic seconds; injectable for tests. */
  clock?: () => number;
  /** Shares the keys across instances, with the same lifetime as in memory. */
  cache?: SharedCache | undefined;
}

/** A cached reader of central's published keys. */
export class CentralKeys {
  readonly baseUrl: string;
  private readonly fetcher: Fetch;
  private readonly clock: () => number;
  private keys = new Map<string, CentralKey>();
  private expires = -Infinity;
  private refreshed = -Infinity;
  private readonly shared: SharedCache | undefined;

  constructor(
    baseUrl: string,
    { fetch: fetcher, allowHttp = false, clock, cache }: CentralKeysOptions = {},
  ) {
    this.baseUrl = origin(baseUrl.replace(/\/+$/, ''), { allowHttp });
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
    this.clock = clock ?? (() => performance.now() / 1000);
    this.shared = cache;
  }

  /** Central's keys from the shared cache, or fetched; `fresh` skips the cache, for a key not seen yet. */
  private async load(fresh = false): Promise<void> {
    const key = `embassy:central-keys:${this.baseUrl}`;
    const kept = fresh ? null : await sharedGet(this.shared, key);
    let body: unknown = kept === null ? undefined : (JSON.parse(kept) as unknown);
    if (body === undefined) {
      try {
        body = await getJson(this.fetcher, this.baseUrl + CENTRAL_KEYS_PATH);
      } catch {
        throw new HandshakeError('central_unreachable');
      }
      if (body === null) throw new HandshakeError('not_central');
      await sharedSet(this.shared, key, JSON.stringify(body), CENTRAL_KEYS_TTL_SECONDS);
    }
    this.keys = await parseCentralKeys(body, { issuer: this.baseUrl });
    this.expires = this.clock() + CENTRAL_KEYS_TTL_SECONDS;
  }

  private usable(kid: string, now: number): CentralKey | null {
    const key = this.keys.get(kid);
    return key && verifiesAt(key, now) ? key : null;
  }

  /** Central's public key with this ID if it signs at `now` (seconds), fetched again once if not known. */
  async key(kid: string, { now }: { now?: number } = {}): Promise<CryptoKey | null> {
    const moment = now ?? Date.now() / 1000;
    const clock = this.clock();
    if (clock >= this.expires) {
      this.refreshed = clock;
      try {
        await this.load();
      } catch (error) {
        // Through an outage, keep answering from what was known, and try again only after a while.
        if (this.keys.size === 0) throw error;
        this.expires = clock + CENTRAL_KEYS_REFRESH_SECONDS;
      }
    }
    let found = this.usable(kid, moment);
    if (!found && clock - this.refreshed >= CENTRAL_KEYS_REFRESH_SECONDS) {
      this.refreshed = clock;
      try {
        await this.load(true);
      } catch {
        return null;
      }
      found = this.usable(kid, moment);
    }
    return found ? loadPublic(found.publicKey) : null;
  }
}

/** Checks that central signed this call, or throws SignatureError. */
export async function verifyCentral(
  method: string,
  targetUri: string,
  headers: Headers,
  body: Bytes,
  { keys, remember, now }: { keys: CentralKeys; remember: NonceCheck; now?: number },
): Promise<Signed> {
  return verify(method, targetUri, headers, body, {
    remember,
    now,
    lookup: async (tenant, kid) => {
      if (tenant !== CENTRAL_NAME) throw new SignatureError('not_central');
      try {
        return await keys.key(kid, { now });
      } catch {
        throw new SignatureError('central_keys_unavailable');
      }
    },
  });
}

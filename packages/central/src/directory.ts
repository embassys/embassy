/**
 * Reading the central directory, and fetching a tenant's own handshake.
 *
 * The directory says which address and keys belong to a tenant name, and
 * whether the tenant is active. Lookups are cached so that sharing keeps
 * working through a short directory outage; a key the cache doesn't know is
 * fetched again at most once every `REFRESH_SECONDS`, which is how a rotated
 * key is picked up without waiting for the cache to expire. Each instance
 * keeps at most `MAX_NAMES` names in memory, dropping the oldest, so lookups
 * of made-up names cannot grow it without end.
 */
import type { Cache } from '@embassys/storage';

type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;
import {
  HANDSHAKE_PATH,
  HandshakeError,
  origin,
  parseHandshake,
  type Tenant,
} from './handshake.ts';
import { isFederationAlg, loadPublic } from './keys.ts';
import { validName } from './names.ts';

export const TTL_SECONDS = 600;
export const MISSING_TTL_SECONDS = 60;
export const REFRESH_SECONDS = 30;
export const MAX_BYTES = 64 * 1024;
/** Names an instance keeps in memory, per map. */
export const MAX_NAMES = 10_000;
const TIMEOUT_MS = 10_000;

/**
 * How central lists a tenant. `outdated`: active, but running a version below
 * central's minimum, so no other server trusts its calls until it updates (D147).
 */
export type TenantStatus = 'pending' | 'active' | 'suspended' | 'outdated';

/** A tenant as the directory lists it. */
export interface DirectoryEntry {
  tenant: Tenant;
  status: TenantStatus;
}

/** A directory record (`GET /v1/tenants/{name}`) as an entry. */
export function directoryEntry(body: Record<string, unknown>): DirectoryEntry {
  const keys: Record<string, string> = {};
  for (const key of Array.isArray(body.keys) ? body.keys : []) {
    if (key && typeof key === 'object' && isFederationAlg((key as Record<string, unknown>).alg)) {
      const k = key as Record<string, unknown>;
      keys[String(k.kid)] = String(k.public_key);
    }
  }
  const name = String(body.name);
  return {
    tenant: {
      name,
      displayName:
        typeof body.display_name === 'string' && body.display_name ? body.display_name : name,
      publicUrl: String(body.public_url),
      keys,
      acceptsExternal: body.accepts_external !== false,
      features: [],
      softwareVersion: typeof body.software_version === 'string' ? body.software_version : null,
      mcpUrl: null,
    },
    status: (body.status as TenantStatus) || 'pending',
  };
}

/** GETs JSON without following redirects; null on 404. */
export async function getJson(fetcher: Fetch, url: string): Promise<unknown> {
  const response = await fetcher(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new HandshakeError('unreachable');
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new HandshakeError('too_large');
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new HandshakeError('not_a_tenant');
  }
}

/** The handshake served at `address`, checked; HandshakeError when it isn't a tenant. */
export async function fetchHandshake(
  fetcher: Fetch,
  address: string,
  { allowHttp = false } = {},
): Promise<Tenant> {
  const base = origin(address, { allowHttp });
  let body: unknown;
  try {
    body = await getJson(fetcher, base + HANDSHAKE_PATH);
  } catch (error) {
    if (error instanceof HandshakeError) throw error;
    throw new HandshakeError('unreachable');
  }
  if (body === null) throw new HandshakeError('not_a_tenant');
  const tenant = await parseHandshake(body, { allowHttp });
  if (tenant.publicUrl !== base) throw new HandshakeError('address_mismatch');
  return tenant;
}

/**
 * The part of the server's shared `Cache` this package uses, so one
 * instance's lookup serves the others. Failures count as misses.
 */
export type SharedCache = Pick<Cache, 'get' | 'set'>;

/** A shared cache read or write that never fails the caller. */
export async function sharedGet(
  cache: SharedCache | undefined,
  key: string,
): Promise<string | null> {
  return cache ? cache.get(key).catch(() => null) : null;
}

export async function sharedSet(
  cache: SharedCache | undefined,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  await cache?.set(key, value, ttlSeconds).catch(() => {});
}

/** Sets `key` as the newest entry, dropping the oldest past `MAX_NAMES`. */
function keep<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_NAMES) map.delete(map.keys().next().value!);
}

export interface DirectoryOptions {
  fetch?: Fetch;
  /** Monotonic seconds; injectable for tests. */
  clock?: () => number;
  /** Shares lookups across instances, with the same lifetimes as in memory. */
  cache?: SharedCache | undefined;
}

/** A cached reader of the central directory. */
export class Directory {
  readonly baseUrl: string;
  private readonly fetcher: Fetch;
  private readonly clock: () => number;
  private readonly cache = new Map<string, { until: number; entry: DirectoryEntry | null }>();
  private readonly refreshed = new Map<string, number>();
  private readonly shared: SharedCache | undefined;

  constructor(baseUrl: string, { fetch: fetcher, clock, cache }: DirectoryOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
    this.clock = clock ?? (() => performance.now() / 1000);
    this.shared = cache;
  }

  private async fetchEntry(name: string, fresh: boolean): Promise<DirectoryEntry | null> {
    const key = `embassy:directory:${this.baseUrl}:${name}`;
    let body: unknown = undefined;
    if (!fresh) {
      const kept = await sharedGet(this.shared, key);
      if (kept !== null) body = JSON.parse(kept) as unknown;
    }
    if (body === undefined) {
      try {
        body = await getJson(
          this.fetcher,
          `${this.baseUrl}/v1/tenants/${encodeURIComponent(name)}`,
        );
      } catch (error) {
        if (error instanceof HandshakeError && error.reason !== 'unreachable') throw error;
        throw new HandshakeError('directory_unreachable');
      }
      const ttl = body && typeof body === 'object' ? TTL_SECONDS : MISSING_TTL_SECONDS;
      await sharedSet(this.shared, key, JSON.stringify(body ?? null), ttl);
    }
    return body && typeof body === 'object'
      ? directoryEntry(body as Record<string, unknown>)
      : null;
  }

  /** The directory's entry for `name`, or null when it lists no such tenant. */
  async tenant(name: string, { fresh = false } = {}): Promise<DirectoryEntry | null> {
    if (!validName(name)) return null;
    const now = this.clock();
    const cached = this.cache.get(name);
    if (cached && !fresh && cached.until > now) return cached.entry;
    let found: DirectoryEntry | null;
    try {
      found = await this.fetchEntry(name, fresh);
    } catch (error) {
      // Through an outage, keep answering from what was known.
      if (cached) return cached.entry;
      throw error;
    }
    keep(this.cache, name, {
      until: now + (found ? TTL_SECONDS : MISSING_TTL_SECONDS),
      entry: found,
    });
    return found;
  }

  /** An active tenant's public key with this ID, refreshed once if it isn't known yet. */
  async key(tenant: string, kid: string): Promise<CryptoKey | null> {
    const usable = (entry: DirectoryEntry | null) =>
      entry?.status === 'active' && kid in entry.tenant.keys ? entry : null;
    let found = usable(await this.tenant(tenant));
    if (!found) {
      const now = this.clock();
      if (now - (this.refreshed.get(tenant) ?? -Infinity) < REFRESH_SECONDS) return null;
      keep(this.refreshed, tenant, now);
      found = usable(await this.tenant(tenant, { fresh: true }));
    }
    return found ? loadPublic(found.tenant.keys[kid]!) : null;
  }
}

export type { Fetch };

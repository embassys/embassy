/**
 * The tenant handshake: what an Embassys server says about itself.
 *
 * Every tenant serves `GET /.well-known/embassys-tenant` without sign-in. The
 * apps read it to check that an address someone typed is an Embassys server and
 * to learn its name; the central directory reads it to check that a server
 * registering a name really answers at the address it gave.
 */
import * as z from 'zod';
import { ALGS, keyAlg, keyId, loadPublic } from './keys.ts';
import { validName } from './names.ts';

export const HANDSHAKE_PATH = '/.well-known/embassys-tenant';
export const PROTOCOL = 'embassys-tenant/1';

export type HandshakeFailure =
  | 'address_invalid'
  | 'address_not_https'
  | 'address_has_path'
  | 'address_mismatch'
  | 'not_a_tenant'
  | 'name_invalid'
  | 'key_invalid'
  | 'key_id_mismatch'
  | 'unreachable'
  | 'too_large'
  | 'directory_unreachable'
  | 'not_central'
  | 'issuer_mismatch'
  | 'central_unreachable';

export class HandshakeError extends Error {
  readonly reason: HandshakeFailure;

  constructor(reason: HandshakeFailure) {
    super(reason);
    this.reason = reason;
    this.name = 'HandshakeError';
  }
}

/**
 * `url` as a bare origin, refusing anything but HTTPS with no path, query or
 * credentials. `allowHttp` admits plain HTTP for local development only.
 */
export function origin(url: string, { allowHttp = false } = {}): string {
  let parts: URL;
  try {
    parts = new URL((url ?? '').trim());
  } catch {
    throw new HandshakeError('address_invalid');
  }
  const scheme = parts.protocol.slice(0, -1);
  if (!(scheme === 'https' || (allowHttp && scheme === 'http'))) {
    throw new HandshakeError('address_not_https');
  }
  if (!parts.hostname || parts.username || parts.password)
    throw new HandshakeError('address_invalid');
  // Judge the path as written: URL would quietly normalise `/.` or `/a/..` to `/`.
  const raw = (url ?? '').trim();
  const path = raw
    .slice(raw.indexOf('//') + 2)
    .replace(/^[^/?#]*/, '')
    .split(/[?#]/)[0];
  if (!['', '/'].includes(path ?? '') || parts.search || parts.hash) {
    throw new HandshakeError('address_has_path');
  }
  // URL already lowercases the host, brackets IPv6 and drops a default port.
  return `${scheme}://${parts.host}`;
}

/**
 * Where the Embassys apps start signing in, as paths on the tenant's address (or
 * URLs elsewhere): the phone apps' `POST` and the web sign-in that comes back
 * to a page.
 */
export interface AuthPaths {
  mobileStart: string;
  webLogin: string;
}

/** The paths the Embassys apps use, which every Embassys server serves (D52, docs/compatibility.md). */
export const DEFAULT_AUTH_PATHS: AuthPaths = {
  mobileStart: '/auth/mobile/start',
  webLogin: '/auth/login',
};

/** A tenant as its handshake (or the directory) describes it. */
export interface Tenant {
  name: string;
  displayName: string;
  publicUrl: string;
  /** kid -> public key */
  keys: Record<string, string>;
  acceptsExternal: boolean;
  features: string[];
  softwareVersion: string | null;
  mcpUrl: string | null;
  /** Where its apps sign in; null when its handshake names none, left out where unknown (a directory entry). */
  auth?: AuthPaths | null;
}

/** A key the handshake lists; a parsed handshake keeps supported signing algorithms. */
const HandshakeKey = z.object({
  kid: z.string().catch(''),
  alg: z.enum(ALGS),
  public_key: z.string().catch(''),
});

/**
 * `embassys-tenant/1`'s handshake document, as a tenant serves it and as one
 * is read. Reading is lenient, so newer servers can add fields: past `protocol`, a field of the
 * wrong type reads as missing, and what is wrong with the name, the address
 * or a key is said by `parseHandshake`.
 */
export const HandshakeV1 = z.object({
  protocol: z.literal(PROTOCOL),
  name: z.string().catch(''),
  display_name: z.string().catch(''),
  public_url: z.string().catch(''),
  mcp_url: z.string().catch(''),
  auth: z.object({ mobile_start: z.string(), web_login: z.string() }).nullable().catch(null),
  keys: z
    .array(z.unknown())
    .catch([])
    .transform((entries) =>
      entries.flatMap((entry) => {
        const key = HandshakeKey.safeParse(entry);
        return key.success ? [key.data] : [];
      }),
    ),
  accepts_external: z.boolean().catch(true),
  features: z
    .array(z.unknown())
    .catch([])
    .transform((features) => features.filter((f): f is string => typeof f === 'string')),
  software_version: z.string().nullable().catch(null),
});
export type HandshakeV1 = z.output<typeof HandshakeV1>;

/** The handshake body a tenant serves. */
export function handshakeDocument(tenant: Tenant): HandshakeV1 {
  const auth = tenant.auth === undefined ? DEFAULT_AUTH_PATHS : tenant.auth;
  return {
    protocol: PROTOCOL,
    name: tenant.name,
    display_name: tenant.displayName,
    public_url: tenant.publicUrl,
    mcp_url: tenant.mcpUrl ?? `${tenant.publicUrl}/mcp`,
    auth: auth && { mobile_start: auth.mobileStart, web_login: auth.webLogin },
    keys: Object.entries(tenant.keys)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([kid, public_key]) => ({ kid, alg: keyAlg(public_key), public_key })),
    accepts_external: tenant.acceptsExternal,
    features: [...tenant.features],
    software_version: tenant.softwareVersion,
  };
}

/** A handshake body as a Tenant, or HandshakeError saying what is wrong with it. */
export async function parseHandshake(body: unknown, { allowHttp = false } = {}): Promise<Tenant> {
  const parsed = HandshakeV1.safeParse(body);
  if (!parsed.success) throw new HandshakeError('not_a_tenant');
  const handshake = parsed.data;
  const name = handshake.name;
  if (!validName(name)) throw new HandshakeError('name_invalid');
  const publicUrl = origin(handshake.public_url, { allowHttp });
  const keys: Record<string, string> = {};
  for (const entry of handshake.keys) {
    try {
      await loadPublic(entry.public_key, entry.alg);
    } catch {
      throw new HandshakeError('key_invalid');
    }
    if (entry.kid !== (await keyId(entry.public_key))) throw new HandshakeError('key_id_mismatch');
    keys[entry.kid] = entry.public_key;
  }
  return {
    name,
    displayName: (handshake.display_name || name).slice(0, 100),
    publicUrl,
    keys,
    acceptsExternal: handshake.accepts_external,
    features: handshake.features,
    softwareVersion: handshake.software_version || null,
    mcpUrl: handshake.mcp_url || null,
    auth: handshake.auth && {
      mobileStart: handshake.auth.mobile_start,
      webLogin: handshake.auth.web_login,
    },
  };
}

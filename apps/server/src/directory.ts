/**
 * This server and its central (Embassys central unless the deployment names
 * another, D112): the `Federation` for a settings entry, registering and
 * re-reading, how central lists it, and what the admin page says when
 * central refuses (D49, D66), naming central as the deployment does.
 */
import { mcpResource } from '@embassys/auth';
import {
  ALG_ML_DSA_65,
  CENTRAL_KEYS_PATH,
  CentralError,
  createFederation,
  directoryEntry,
  externalSigningKey,
  keyAlg,
  keyId,
  loadPrivate,
  origin,
  parseCentralKeys,
  type DirectoryEntry,
  type Federation,
  type PeerPins,
  type SigningKey,
  type TenantStatus,
} from '@embassys/central';
import type { Fetch } from '@embassys/connector-sdk';
import { onServer, type AppLinks, type Signer } from '@embassys/core';
import type { Cache, NonceStore } from '@embassys/storage';
import { messageOf, type Log } from './log.ts';
import type { ServerSettings } from './settings.ts';
import { SOFTWARE_VERSION } from './version.ts';

export type FederationEntry = NonNullable<ServerSettings['federation']>;

function federationPublicKey(key: { alg: string; publicKey: JsonWebKey }): string | null {
  if (key.alg === 'Ed25519' && typeof key.publicKey.x === 'string') return key.publicKey.x;
  const pub = (key.publicKey as JsonWebKey & { pub?: unknown }).pub;
  if (key.alg === 'ML-DSA-65' && typeof pub === 'string') return pub;
  return null;
}

/**
 * Checks whether central advertises an `ml-dsa-65` key at `/.well-known/embassys-central`.
 * Best-effort: any network/parse failure returns false so startup stays on Ed25519.
 */
async function centralSupportsMlDsa65(
  fetcher: Fetch,
  centralUrl: string,
  allowHttp: boolean,
): Promise<boolean> {
  try {
    const base = origin(centralUrl.replace(/\/+$/, ''), { allowHttp });
    const response = await fetcher(base + CENTRAL_KEYS_PATH, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json' },
    });
    if (response.status !== 200) return false;
    const keys = await parseCentralKeys(await response.json(), { issuer: base });
    for (const key of keys.values()) {
      if (keyAlg(key.publicKey) === ALG_ML_DSA_65) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether central already trusts `mlKid` for `tenant` (or does not list `tenant` yet).
 * Returns false when central lists `tenant` only with older keys, so we publish both keys
 * while signing with Ed25519 until central syncs `mlKid` into its directory.
 */
async function centralAcceptsKey(
  fetcher: Fetch,
  centralUrl: string,
  tenant: string,
  mlKid: string,
): Promise<boolean> {
  try {
    const base = centralUrl.replace(/\/+$/, '');
    const response = await fetcher(`${base}/v1/tenants/${encodeURIComponent(tenant)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json' },
    });
    if (response.status === 404) return true;
    if (response.status !== 200) return false;
    const body = (await response.json()) as Record<string, unknown>;
    const parsed = directoryEntry(body);
    return mlKid in parsed.tenant.keys;
  } catch {
    return false;
  }
}

/**
 * Everything said to central and other servers goes through `Federation`, so
 * a new protocol version changes `@embassys/central` and nothing here.
 */
export async function federationFor(
  entry: FederationEntry,
  {
    serverName,
    publicUrl,
    centralUrl,
    links,
    nonces,
    fetch,
    cache,
    pins,
    signer,
    federationAlg = 'Ed25519',
  }: {
    serverName: string;
    publicUrl: string;
    centralUrl: string;
    /** Where the apps sign in (D99): the server's links. */
    links: AppLinks;
    nonces: NonceStore;
    fetch: Fetch;
    cache: Cache | undefined;
    /** Other servers' keys as first seen (D205). */
    pins?: PeerPins | undefined;
    /** External asymmetric signer for federation identity keys (for example, AWS KMS). */
    signer?: Signer | undefined;
    /** Signing algorithm requested from `signer` for federation calls (`'auto'`, `'Ed25519'`, or `'ML-DSA-65'`). */
    federationAlg?: 'auto' | 'Ed25519' | 'ML-DSA-65' | undefined;
  },
): Promise<Federation> {
  const allowHttp = new URL(publicUrl).protocol === 'http:';
  let signingKey: SigningKey;
  let previousPublicKeys: string[] = [];
  if (signer) {
    let chosenAlg: 'Ed25519' | 'ML-DSA-65';
    let stagedPublicKeys: string[] = [];
    if (federationAlg === 'auto') {
      if (await centralSupportsMlDsa65(fetch, centralUrl, allowHttp)) {
        const mlKey = await signer.current('federation', 'ML-DSA-65');
        const mlPub = federationPublicKey(mlKey);
        if (mlPub && (await centralAcceptsKey(fetch, centralUrl, entry.name, await keyId(mlPub)))) {
          chosenAlg = 'ML-DSA-65';
        } else {
          chosenAlg = 'Ed25519';
          if (mlPub) stagedPublicKeys = [mlPub];
        }
      } else {
        chosenAlg = 'Ed25519';
      }
    } else {
      chosenAlg = federationAlg;
    }
    const active = await signer.current('federation', chosenAlg);
    const activePub = federationPublicKey(active);
    if (!activePub) {
      throw new Error(`federation signer returned a ${chosenAlg} JWK without public key material`);
    }
    signingKey = await externalSigningKey(activePub, (msg) => active.sign(msg));
    const listed = await signer.keys('federation');
    previousPublicKeys = [
      ...new Set([
        ...stagedPublicKeys,
        ...listed
          .map((key) => federationPublicKey(key))
          .filter((pub): pub is string => pub !== null && pub !== signingKey.publicKey),
      ]),
    ];
  } else {
    signingKey = await loadPrivate(entry.signingKey);
  }
  return createFederation('embassys-tenant/1', {
    identity: {
      name: entry.name,
      displayName: serverName,
      publicUrl,
      signingKey,
      previousPublicKeys,
      // The owner's Public or Private on central's portal, pushed here.
      acceptsExternal: entry.acceptsExternal,
      softwareVersion: SOFTWARE_VERSION,
      mcpUrl: mcpResource(publicUrl),
      features: [],
      // Where the apps sign in: paths on this server (D52, D99).
      auth: {
        mobileStart: onServer(links.mobileStart(), publicUrl),
        webLogin: onServer(links.webLogin(), publicUrl),
      },
    },
    centralUrl,
    apiKey: entry.apiKey,
    // A server on localhost (HTTP only there) talks to other local ones, for development.
    allowHttp,
    nonces,
    fetch,
    cache,
    pins,
  });
}

/** How central lists this server, for the admin page; null when it has no API key yet. */
export async function listing(
  federation: Federation | null,
  entry: FederationEntry | null,
  publicUrl: string,
): Promise<TenantStatus | 'unlisted' | 'unknown' | null> {
  if (!federation || !entry?.apiKey) return null;
  try {
    const found = await federation.central.lookup(entry.name);
    if (!found) return 'unlisted';
    // Listed under this name, but for another server.
    return found.tenant.publicUrl === publicUrl ? found.status : 'unlisted';
  } catch {
    return 'unknown';
  }
}

/** Central's entry for this server after `call`, or what to tell the admin. */
export async function askCentral(
  log: Log,
  call: () => Promise<DirectoryEntry>,
  name: string,
  address: string,
  central: string,
): Promise<DirectoryEntry | string> {
  try {
    return await call();
  } catch (failure) {
    if (!(failure instanceof CentralError) || failure.status >= 500) {
      log.error('central.unreachable', { message: messageOf(failure) });
      return `${central} could not be reached. Try again in a moment.`;
    }
    return centralRefusal(failure.reason, name, address, central);
  }
}

/** Registers this server with central, or has central re-read it when it already is. */
export async function register(
  client: Federation,
  contact: string | null,
): Promise<DirectoryEntry> {
  try {
    return await client.central.register({ contact: contact ?? undefined });
  } catch (failure) {
    // Registered before, or defined on the portal and checked there.
    if (!(failure instanceof CentralError && failure.reason === 'name_taken')) throw failure;
    return client.central.sync().catch(() => {
      throw failure;
    });
  }
}

/** What the admin page says when central refuses to list this server. */
function centralRefusal(reason: string, name: string, address: string, central: string): string {
  if (reason === 'name_taken') return `Another server already uses ${name} on ${central}.`;
  if (reason === 'name_reserved' || reason === 'name_invalid')
    return `${central} doesn’t allow ${name} as a name.`;
  if (reason === 'address_taken')
    return `Another server on ${central} already has the address ${address}.`;
  if (reason === 'api_key_invalid' || reason === 'api_key_missing')
    return `${central} doesn’t accept that API key. Copy it again from the portal.`;
  if (reason === 'api_key_not_owner')
    return `${name} belongs to another ${central} account. Use the API key of the account that defined it on the portal.`;
  if (reason === 'tenant_suspended') return `${central} has suspended ${name}.`;
  if (reason === 'tenant_not_found') return `${central} doesn’t list ${name} yet.`;
  if (reason.startsWith('handshake_'))
    return `${central} couldn’t read this server at ${address} (${reason}). Check the address above.`;
  return `${central} refused to list this server (${reason}).`;
}

/** What the admin page says once central (named `central`) lists this server. */
export function listedNotice(name: string, status: TenantStatus, central: string): string {
  if (status === 'active') return `This server is ${name} on ${central}.`;
  if (status === 'pending')
    return `This server is ${name} on ${central}, waiting for ${central} to approve it.`;
  return `${central} has suspended ${name}.`;
}

/**
 * This server and its central (Embassys central unless the deployment names
 * another, D112): the `Federation` for a settings entry, registering and
 * re-reading, how central lists it, and what the admin page says when
 * central refuses (D49, D66), naming central as the deployment does.
 */
import { mcpResource } from '@embassys/auth';
import {
  CentralError,
  createFederation,
  externalSigningKey,
  loadPrivate,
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
  },
): Promise<Federation> {
  let signingKey: SigningKey;
  let previousPublicKeys: string[] = [];
  if (signer) {
    const active = await signer.current('federation', 'Ed25519');
    if (typeof active.publicKey.x !== 'string') {
      throw new Error('federation signer returned an Ed25519 JWK without an x coordinate');
    }
    signingKey = await externalSigningKey(active.publicKey.x, (msg) => active.sign(msg));
    const listed = await signer.keys('federation');
    previousPublicKeys = listed
      .map((key) =>
        key.alg === 'Ed25519' && typeof key.publicKey.x === 'string' ? key.publicKey.x : null,
      )
      .filter((pub): pub is string => pub !== null && pub !== signingKey.publicKey);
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
    allowHttp: new URL(publicUrl).protocol === 'http:',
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

/**
 * Custom connectors on this server (D208): the connectors people define in a
 * connector file (`@embassys/connector-manifest`), kept in the settings store
 * with every version they published, and loaded into the registry each time
 * the server is built.
 *
 * One value holds the index: each connector, its developer, its tier (private
 * to its developer, approved for everyone, or official with tools of its
 * own), the version it serves and the versions waiting for review. Each
 * published version is a value of its own that never changes: the file's text
 * and the operations it kept from each document. Every change to the index
 * puts a new `customRevision` in the settings row, so every instance builds
 * the server again, as it does when the admin saves a setting.
 *
 * Calls a custom connector makes to its provider reach only public addresses:
 * its developer chose them, so `localhost`, an address literal on a private
 * network and anything but https are refused, at every redirect too. Where
 * the platform gives a checked `fetch` (`publicFetch` on Node), each name is
 * resolved, refused if any of its addresses is not public, and the
 * connection goes to the address checked (D243); elsewhere names are left to
 * the platform's egress, as for webhooks (D60).
 */
import {
  apiFromJson,
  compileConnector,
  parseConnectorFile,
  sha256,
  type CompiledConnector,
  type ImportedApi,
  type Operation,
} from '@embassys/connector-manifest';
import { ConnectorError, type ConnectorRegistry, type Fetch } from '@embassys/connector-sdk';
import type { Vault } from '@embassys/core';
import type { Id, SettingsStore } from '@embassys/storage';
import * as z from 'zod';
import { messageOf, type Log } from './log.ts';
import type { CustomConnectors } from './settings.ts';
import { BlockedAddress, privateHost } from './webhooks.ts';

export const CUSTOM_INDEX_KEY = 'custom-connectors';

/**
 * Where a published version is kept, by the SHA-256 of what it holds: written
 * once and never changed, and the same content always the same key.
 */
export const versionKey = (id: string, hash: string) => `custom-connector:${id}#${hash}`;

/** The most connectors one developer holds, and versions one connector keeps. */
export const MAX_CONNECTORS_PER_DEVELOPER = 10;
export const MAX_VERSIONS = 100;
/** The most people a developer invites to test a private connector. */
export const MAX_TESTERS = 3;

/** The largest version kept, file and operations together, in characters. */
export const MAX_VERSION_CHARS = 1_500_000;

/** Who can use a connector: its developer alone, everyone on the server, or everyone with tools of its own. */
export const TIERS = ['private', 'approved', 'official'] as const;
export type CustomTier = (typeof TIERS)[number];

const version = z.object({
  version: z.string(),
  /** The SHA-256 of what was published, as the developer and the reviewer see it. */
  hash: z.string(),
  publishedAt: z.string(),
  /** Where it is in review: none asked, waiting, approved, or sent back with notes. */
  review: z.enum(['none', 'pending', 'approved', 'changes_requested']),
  notes: z.string().nullable().default(null),
});
export type CustomVersion = z.infer<typeof version>;

const entry = z.object({
  id: z.string(),
  ownerId: z.string(),
  title: z.string(),
  tier: z.enum(TIERS),
  /** The version everyone it serves is served; null before one passed the checks. */
  live: z.string().nullable(),
  versions: z.array(version),
  /** Suspended by a reviewer: nothing of it is served, its connections pause. */
  suspended: z.object({ at: z.string(), reason: z.string() }).nullable().default(null),
  /** The people its developer invited to test it while it is private, at most `MAX_TESTERS` (D215). */
  testers: z
    .array(z.object({ userId: z.string(), email: z.string(), invitedAt: z.string() }))
    .default([]),
  /** Its provider app's OAuth client, sealed; null for an API key connector or before it is given. */
  client: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CustomEntry = z.infer<typeof entry>;

const index = z.object({ connectors: z.record(z.string(), entry) });
export type CustomIndex = z.infer<typeof index>;

const stored = z.object({
  file: z.string(),
  apis: z.record(
    z.string(),
    z.object({ name: z.string(), operations: z.array(z.custom<Operation>()) }),
  ),
  /** The portal's form it was saved from (D221): its rule template, and where each API's document came from. */
  form: z
    .object({
      rules: z.string(),
      apis: z.array(z.object({ name: z.string(), url: z.string().nullable() })),
    })
    .optional(),
});
export type StoredVersion = z.infer<typeof stored>;

const client = z.object({ clientId: z.string(), clientSecret: z.string() });
const CLIENT_CONTEXT = (id: string) => `custom-connector/${id}/client`;

/** Whether a connector ID is a custom connector's: their names are `@namespace/connector`. */
export const isCustomId = (id: string) => id.startsWith('@');

/** Where a person opens a custom connector in the web app: to connect it, or, its developer, to work on it. */
export const customPage = (publicUrl: string, connectorId: string) =>
  `${publicUrl}/app/developers/connectors/${encodeURIComponent(connectorId)}`;

/** Raised when the index changed under a write too often to apply it. */
export class CustomConflict extends Error {
  constructor() {
    super('The custom connectors changed meanwhile; try again.');
  }
}

/** The index and the published versions, in the settings store. */
export class CustomConnectorStore {
  private readonly store: SettingsStore;
  private readonly vault: Vault;

  constructor(store: SettingsStore, vault: Vault) {
    this.store = store;
    this.vault = vault;
  }

  /** The index as stored, and its text for a compare-and-swap; empty before the first connector. */
  async read(): Promise<{ raw: string | null; index: CustomIndex }> {
    const raw = await this.store.get(CUSTOM_INDEX_KEY);
    return { raw, index: raw ? index.parse(JSON.parse(raw)) : { connectors: {} } };
  }

  /**
   * Applies `change` to the index and stores it, again from what is stored if
   * someone changed it meanwhile; `change` returns the value it reports.
   */
  async change<T>(change: (index: CustomIndex) => T): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { raw, index: current } = await this.read();
      const next = structuredClone(current);
      const result = change(next);
      const text = JSON.stringify(next);
      const done =
        raw === null
          ? await this.store.create(CUSTOM_INDEX_KEY, text)
          : await this.store.swap(CUSTOM_INDEX_KEY, raw, text);
      if (done) return result;
    }
    throw new CustomConflict();
  }

  /**
   * Keeps what a version holds, by its SHA-256, and gives that hash; the same
   * content kept again is the same value, so a publish that failed after it can be repeated.
   */
  async putVersion(id: string, value: StoredVersion): Promise<string> {
    const text = JSON.stringify(value);
    const hash = await sha256(new TextEncoder().encode(text));
    await this.store.create(versionKey(id, hash), text);
    return hash;
  }

  /** What a version holds, by the hash its entry records. */
  async version(id: string, hash: string): Promise<StoredVersion | null> {
    const raw = await this.store.get(versionKey(id, hash));
    return raw ? stored.parse(JSON.parse(raw)) : null;
  }

  /** The OAuth client sealed for the index, bound to its connector. */
  sealClient(id: string, value: { clientId: string; clientSecret: string }): Promise<string> {
    return this.vault.seal(JSON.stringify(value), CLIENT_CONTEXT(id));
  }

  async openClient(
    id: string,
    sealed: string,
  ): Promise<{ clientId: string; clientSecret: string }> {
    return client.parse(JSON.parse(await this.vault.open(sealed, CLIENT_CONTEXT(id))));
  }
}

/** A version's stored operations as the compiler takes them. */
export function apisOf(value: StoredVersion): Record<string, ImportedApi> {
  return Object.fromEntries(
    Object.entries(value.apis).map(([name, api]) => [name, apiFromJson(api)]),
  );
}

/** A stored version compiled again, as the server serves it; problems only if the compiler changed. */
export function compileStored(value: StoredVersion): {
  connector: CompiledConnector | null;
  problems: string[];
} {
  const parsed = parseConnectorFile(value.file);
  if (!parsed.file)
    return { connector: null, problems: parsed.problems.map((p) => `${p.path}: ${p.message}`) };
  const compiled = compileConnector(parsed.file, apisOf(value));
  return compiled.connector
    ? { connector: compiled.connector, problems: [] }
    : { connector: null, problems: compiled.problems.map((p) => `${p.path}: ${p.message}`) };
}

/** A connector the server serves, with who may use it. */
export interface ServedCustom {
  entry: CustomEntry;
  compiled: CompiledConnector;
  /** The version it serves. */
  version: string;
}

/** What the server knows of its custom connectors for one build: who may use each, and how. */
export class CustomCatalog {
  readonly served: ReadonlyMap<string, ServedCustom>;
  readonly mode: CustomConnectors;

  constructor(mode: CustomConnectors, served: Map<string, ServedCustom>) {
    this.mode = mode;
    this.served = served;
  }

  /** Whether this build serves `connectorId` from the custom connectors, for the checks that apply only to them. */
  isCustom(connectorId: string): boolean {
    return this.served.has(connectorId);
  }

  /**
   * Whether `userId` may connect, see or run a connector: any but a private
   * custom one, which only its developer and the testers they invited may
   * (D215). One the server does not serve is not registered either, so
   * connecting it fails as for any unknown connector.
   */
  mayUse(userId: Id<'user'> | string, connectorId: string): boolean {
    const served = this.served.get(connectorId);
    if (!served || served.entry.tier !== 'private') return true;
    return served.entry.ownerId === userId || served.entry.testers.some((t) => t.userId === userId);
  }

  /** Whether `userId` uses a private connector as one of its invited testers, not its developer. */
  tests(userId: Id<'user'> | string, connectorId: string): boolean {
    const entry = this.served.get(connectorId)?.entry;
    return !!entry && entry.tier === 'private' && entry.testers.some((t) => t.userId === userId);
  }

  /** The capabilities that are not tools of their own: every custom one but an official connector's. */
  hiddenTools(): Set<string> {
    const hidden = new Set<string>();
    for (const served of this.served.values())
      if (served.entry.tier !== 'official')
        for (const capability of served.compiled.capabilities) hidden.add(capability.id);
    return hidden;
  }

  /** Every capability of a served custom connector, official ones too. */
  customCapabilities(): Set<string> {
    return new Set(
      [...this.served.values()].flatMap((s) => s.compiled.capabilities.map((c) => c.id)),
    );
  }

  /** The connectors `userId` may use that are found through `find_actions`: approved ones, and their own private ones. */
  findable(userId: Id<'user'> | string): ServedCustom[] {
    return [...this.served.values()].filter(
      (served) => served.entry.tier !== 'official' && this.mayUse(userId, served.entry.id),
    );
  }
}

/** How many redirects a custom connector's call follows, each checked as the first address is. */
export const MAX_REDIRECTS = 5;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function blocked(host: string): ConnectorError {
  return new ConnectorError('provider_configuration_error', `blocked address ${host}`);
}

/** The refusal behind a failed call, if a checked lookup refused its address. */
function refusalIn(error: unknown): BlockedAddress | null {
  let at: unknown = error;
  for (let depth = 0; at instanceof Error && depth < 8; depth++, at = at.cause)
    if (at instanceof BlockedAddress || at.name === 'BlockedAddress') return at as BlockedAddress;
  return null;
}

/**
 * Refuses a custom connector's call to anything but a public https address:
 * `localhost`, an address literal on a private network, or a name the
 * checked `fetch` underneath finds a private address for (D243). A redirect
 * is followed here, never by `fetch`, so each address it leads to is checked
 * before anything is sent there: at most `MAX_REDIRECTS`, `Authorization`,
 * `Cookie` and `Proxy-Authorization` dropped on a move to another origin, and
 * a 303, or a 301 or 302 after a POST, followed as a GET without a body, as
 * `fetch` does. A call that asks for `redirect: 'manual'` gets the redirect.
 */
export function publicOnly(fetch: Fetch): Fetch {
  return async (input, init) => {
    const first = new Request(input, init);
    const mode = first.redirect;
    let method = first.method;
    let url = new URL(first.url);
    const headers = new Headers(first.headers);
    let body: ArrayBuffer | null =
      first.body && method !== 'GET' && method !== 'HEAD' ? await first.arrayBuffer() : null;
    for (let hops = 0; ; hops++) {
      if (url.protocol !== 'https:' || privateHost(url.hostname)) throw blocked(url.host);
      let response: Response;
      try {
        response = await fetch(url.href, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: first.signal,
        });
      } catch (error) {
        const refused = refusalIn(error);
        throw refused ? blocked(refused.host) : error;
      }
      const location = response.headers.get('location');
      if (mode === 'manual' || !REDIRECTS.has(response.status) || location === null)
        return response;
      await response.body?.cancel();
      if (mode === 'error' || hops >= MAX_REDIRECTS)
        throw new ConnectorError('upstream_error', `too many redirects from ${url.host}`);
      const next = new URL(location, url);
      if (next.origin !== url.origin)
        for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
      if (
        response.status === 303
          ? method !== 'HEAD'
          : (response.status === 301 || response.status === 302) && method === 'POST'
      ) {
        if (method !== 'HEAD') method = 'GET';
        body = null;
        for (const name of [
          'content-type',
          'content-length',
          'content-encoding',
          'content-language',
        ])
          headers.delete(name);
      }
      url = next;
    }
  };
}

/**
 * The custom connectors this build serves, registered: none while the switch
 * is off; with `approved`, only approved and official ones; with `on`, every
 * one with a live version that is not suspended, private ones too. A version
 * that no longer compiles, or a client that no longer opens, is logged and
 * left out, so the server still starts.
 */
export async function loadCustom(options: {
  mode: CustomConnectors;
  store: CustomConnectorStore;
  registry: ConnectorRegistry;
  log: Log;
}): Promise<CustomCatalog> {
  const { mode, store, registry, log } = options;
  const served = new Map<string, ServedCustom>();
  if (mode === 'off') return new CustomCatalog(mode, served);
  const { index } = await store.read();
  for (const entry of Object.values(index.connectors)) {
    if (!entry.live || entry.suspended) continue;
    if (mode === 'approved' && entry.tier === 'private') continue;
    try {
      const live = entry.versions.find((v) => v.version === entry.live);
      const value = live ? await store.version(entry.id, live.hash) : null;
      if (!value) throw new Error(`version ${entry.live} is missing`);
      const { connector, problems } = compileStored(value);
      if (!connector) throw new Error(problems.join('; '));
      const definition = connector.definition;
      if (definition.auth.type === 'api_key') registry.add(definition, {});
      else if (entry.client)
        registry.add(definition, await store.openClient(entry.id, entry.client));
      // An OAuth connector without its client yet: its tools answer not_connected.
      else registry.offer(definition);
      served.set(entry.id, { entry, compiled: connector, version: entry.live });
    } catch (failure) {
      log.error('custom_connector.not_loaded', {
        connector: entry.id,
        message: messageOf(failure),
      });
    }
  }
  return new CustomCatalog(mode, served);
}

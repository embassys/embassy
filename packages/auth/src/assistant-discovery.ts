/**
 * How the authorization server finds an assistant that names itself by a
 * URL, a Client ID Metadata Document (D132). Better Auth's own discovery
 * fetches, checks and stores the document; around it:
 *
 * - Nothing is written for a caller nobody is signed in as. The document is
 *   fetched and checked at authorize as the draft asks, and the client is
 *   answered from it, but its row is stored only once a person is signed in,
 *   or when the server's own code asks (`rememberAssistant`), since a
 *   person's consent and tokens point at it. Until then the rows Better Auth
 *   would have stored (the client and its links to `/mcp`) are kept for the
 *   request alone, and its reads see them (`withProvisionalRows`).
 * - Trusted assistants (`trusted`, by host) have a fetch budget of their own,
 *   so documents from other hosts cannot spend it.
 * - An assistant stored before keeps working while its budget is spent: its
 *   stored row is answered until its document can be fetched again.
 * - With `trustedOnly`, an assistant from any other host is refused before
 *   anything is fetched.
 * - A document may list several ways to authenticate at the token endpoint
 *   (`token_endpoint_auth_methods_supported`) besides the one it prefers
 *   (`token_endpoint_auth_method`), which Better Auth keeps as the client's
 *   only one. A token request that sends no client credentials is taken as
 *   from a public client (`none`, with PKCE) when the document lists `none`,
 *   though it prefers `private_key_jwt`: ChatGPT's server signs its requests,
 *   while OpenAI's plugin dashboard sends none (`publicExchange`).
 * - A document's `client_uri` may be on another origin than the document,
 *   as Muse's is (D287). Only `post_logout_redirect_uris` must share its
 *   origin; the consent page never shows a `client_uri` it cannot vouch for.
 */
import { createCimdClientDiscovery } from '@better-auth/cimd';
import {
  defineRequestState,
  getCurrentDBAdapterAsyncLocalStorage,
  hasRequestState,
} from '@better-auth/core/context';
import { extendOAuthProvider, type ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import type { BetterAuthOptions, BetterAuthPlugin, DBAdapter, Where } from 'better-auth';
import { getSessionFromCtx } from 'better-auth/api';

/**
 * Hosts whose assistants serve metadata documents, trusted unless a
 * deployment or admin names its own: Claude and Claude Code (`claude.ai`)
 * and ChatGPT (`chatgpt.com`). Only hosts known to serve documents.
 */
export const DEFAULT_TRUSTED_ASSISTANTS: readonly string[] = ['claude.ai', 'chatgpt.com'];

/** A host name a trusted assistant may be listed by, such as `claude.ai`. */
export const ASSISTANT_HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export interface AssistantDiscoveryOptions {
  fetchClientMetadata: ClientMetadataResourceFetch;
  /** Hosts whose assistants are trusted; each also covers the hosts under it. */
  trusted: readonly string[];
  /** Refuses every assistant that names itself by a URL on another host. */
  trustedOnly: boolean;
}

type Discovery = ReturnType<typeof createCimdClientDiscovery>;
type Resolve = Discovery['resolve'];
type ResolveContext = Parameters<Resolve>[0];
type DatabaseAdapter = ResolveContext['context']['adapter'];

/** Whether the assistant at `clientId` is on one of `hosts`, or under one. */
export function trustedAssistant(clientId: string, hosts: readonly string[]): boolean {
  if (!URL.canParse(clientId)) return false;
  const host = new URL(clientId).hostname.toLowerCase();
  return hosts.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/** Better Auth's discovery of metadata documents, as the server uses it. */
export function assistantDiscoveryPlugin(options: AssistantDiscoveryOptions): BetterAuthPlugin {
  const settings = {
    fetchClientMetadataResource: options.fetchClientMetadata,
    metadataProfile: 'mcp-2026-07-28' as const,
    // A `client_uri` on another origin is taken, never shown (D287):
    // `client` in service.ts answers the document's own origin instead.
    originBoundFields: ['post_logout_redirect_uris'],
  };
  // Each keeps its own fetch budget and cache.
  const trusted = createCimdClientDiscovery(settings);
  const others = createCimdClientDiscovery(settings);
  const isTrusted = (clientId: string) => trustedAssistant(clientId, options.trusted);
  const methods = documentMethods(options.fetchClientMetadata);
  const find: Resolve = async (ctx, clientId, stored) => {
    const inner = isTrusted(clientId) ? trusted : others;
    if (stored) {
      try {
        return await inner.resolve(ctx, clientId, stored);
      } catch (error) {
        if (budgetSpent(error)) return stored;
        throw error;
      }
    }
    if (await maySave(ctx)) return inner.resolve(ctx, clientId, null);
    return withoutWrites(ctx.context.adapter, () => inner.resolve(ctx, clientId, null));
  };
  const discovery: Discovery = {
    ...trusted,
    matches: (clientId) =>
      trusted.matches(clientId) && (!options.trustedOnly || isTrusted(clientId)),
    async resolve(ctx, clientId, stored) {
      const client = await find(ctx, clientId, stored);
      return client && (await publicExchange(ctx, client, methods))
        ? { ...client, tokenEndpointAuthMethod: 'none' }
        : client;
    },
  };
  return {
    id: 'embassy-assistant-discovery',
    init(ctx) {
      extendOAuthProvider(ctx, { clientDiscovery: discovery });
    },
  };
}

/** Better Auth's refusal when a fetch would go over its budget. */
function budgetSpent(error: unknown): boolean {
  const body = (error as { body?: { error?: unknown } } | null)?.body;
  return body?.error === 'temporarily_unavailable';
}

type Client = NonNullable<Awaited<ReturnType<Resolve>>>;

/**
 * Whether this is a token request with no client credentials from an
 * assistant whose document prefers `private_key_jwt` but lists `none` too, so
 * Better Auth may take it as from a public client, PKCE and all.
 */
async function publicExchange(
  ctx: ResolveContext,
  client: Client,
  methods: (clientId: string) => Promise<readonly string[]>,
): Promise<boolean> {
  if (client.tokenEndpointAuthMethod !== 'private_key_jwt' || ctx.path !== '/oauth2/token') {
    return false;
  }
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const credentials = ['client_secret', 'client_assertion', 'client_assertion_type'];
  if (credentials.some((field) => body[field] !== undefined)) return false;
  if (ctx.headers?.get('authorization')) return false;
  return (await methods(client.clientId)).includes('none');
}

/** How long a document's list of token endpoint methods is used before it is read again. */
const METHODS_FOR_MS = 5 * 60_000;
/** The most documents whose lists are kept. */
const METHODS_KEPT = 200;
/** Better Auth's own limit on a metadata document. */
const DOCUMENT_BYTES = 5 * 1024;

/**
 * Reads `token_endpoint_auth_methods_supported` from an assistant's metadata
 * document, which Better Auth does not keep, through the same fetch as the
 * document itself; an empty list when it cannot be read.
 */
function documentMethods(
  fetchClientMetadata: ClientMetadataResourceFetch,
): (clientId: string) => Promise<readonly string[]> {
  const kept = new Map<string, { methods: readonly string[]; at: number }>();
  return async (clientId) => {
    const now = Date.now();
    const known = kept.get(clientId);
    if (known && now - known.at < METHODS_FOR_MS) return known.methods;
    const methods = await readMethods(fetchClientMetadata, clientId).catch(() => []);
    kept.delete(clientId);
    kept.set(clientId, { methods, at: now });
    if (kept.size > METHODS_KEPT) kept.delete(kept.keys().next().value!);
    return methods;
  };
}

async function readMethods(
  fetchClientMetadata: ClientMetadataResourceFetch,
  clientId: string,
): Promise<readonly string[]> {
  const response = await fetchClientMetadata(clientId, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200) return [];
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > DOCUMENT_BYTES) return [];
  const document = JSON.parse(text) as Record<string, unknown>;
  const listed = document.token_endpoint_auth_methods_supported;
  if (document.client_id !== clientId || !Array.isArray(listed)) return [];
  return listed.filter((method): method is string => typeof method === 'string');
}

/** Whether a client found now may be stored: a person is signed in, or no request asks. */
async function maySave(ctx: ResolveContext): Promise<boolean> {
  if (!ctx.headers) return true;
  return Boolean(await getSessionFromCtx(ctx).catch(() => null));
}

/** A row the current request would have stored, by Better Auth's model name. */
interface ProvisionalRow {
  model: string;
  row: Record<string, unknown>;
}

const provisional = defineRequestState<ProvisionalRow[]>(() => []);

/** The rows of `model` this request kept that every clause of `where` matches by equality. */
async function provisionalRows(
  model: string,
  where: readonly Where[] | undefined,
): Promise<Record<string, unknown>[]> {
  if (!(await hasRequestState())) return [];
  const kept = (await provisional.get()).filter((one) => one.model === model);
  if (kept.length === 0) return [];
  const clauses = where ?? [];
  // Only plain equalities joined by AND; anything else finds no kept row.
  if (clauses.some((c) => (c.operator ?? 'eq') !== 'eq' || (c.connector ?? 'AND') !== 'AND'))
    return [];
  return kept.map((one) => one.row).filter((row) => clauses.every((c) => row[c.field] === c.value));
}

type AdapterFactory = (options: BetterAuthOptions) => DBAdapter<BetterAuthOptions>;

/**
 * The database, whose reads also find the rows this request kept instead
 * of storing them (see the top of this file).
 */
export function withProvisionalRows(database: AdapterFactory): AdapterFactory {
  return (options) => {
    const adapter = database(options);
    const findOne: DBAdapter['findOne'] = async (query) =>
      (await adapter.findOne(query)) ??
      ((await provisionalRows(query.model, query.where))[0] as never) ??
      null;
    const findMany: DBAdapter['findMany'] = async (query) =>
      [
        ...(await adapter.findMany(query)),
        ...(await provisionalRows(query.model, query.where)),
      ] as never;
    return { ...adapter, findOne, findMany };
  };
}

/**
 * Runs `work` as if inside a transaction on an adapter that reads the
 * database and writes nothing: a row it creates is kept for this request.
 */
async function withoutWrites<T>(adapter: DatabaseAdapter, work: () => T | Promise<T>): Promise<T> {
  const store = await getCurrentDBAdapterAsyncLocalStorage();
  const { transaction: _transaction, ...database } = adapter;
  const reads: Omit<DatabaseAdapter, 'transaction'> = {
    ...database,
    create: async ({ model, data }) => {
      const row = { id: crypto.randomUUID(), ...data } as Record<string, unknown>;
      if (await hasRequestState())
        await provisional.set([...(await provisional.get()), { model, row }]);
      return row as never;
    },
    update: async () => null,
    updateMany: async () => 0,
    delete: async () => {},
    deleteMany: async () => 0,
    consumeOne: async () => null,
    incrementOne: async () => null,
  };
  return store.run({ adapter: reads, pendingHooks: [], isTransactionActive: true }, async () =>
    work(),
  );
}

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
  };
  // Each keeps its own fetch budget and cache.
  const trusted = createCimdClientDiscovery(settings);
  const others = createCimdClientDiscovery(settings);
  const isTrusted = (clientId: string) => trustedAssistant(clientId, options.trusted);
  const discovery: Discovery = {
    ...trusted,
    matches: (clientId) =>
      trusted.matches(clientId) && (!options.trustedOnly || isTrusted(clientId)),
    async resolve(ctx, clientId, stored) {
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

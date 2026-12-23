/**
 * Connecting provider accounts and keeping their tokens fresh.
 *
 * The flow is OAuth authorization code with PKCE: `start` (or `begin`, for one
 * kind of data) stores a one-time attempt and returns the provider's consent
 * URL; the provider redirects back to `/v1/connections/<connector>/callback`,
 * where `complete` (`take`, then `finish`) exchanges the code, checks the
 * granted scopes and saves the sealed tokens. Where a deployment's credential
 * broker holds a connector's credentials (D104, `./broker.ts`), the broker
 * says where the browser goes and exchanges the callback's code, and the
 * connection keeps only the broker's handle, sealed in place of the token.
 */
import {
  apiKeyOf,
  codeChallenge,
  ConnectorError,
  deviceOf,
  oauthOf,
  ConnectorRegistry,
  randomToken,
  type ConfiguredConnector,
  type Fetch,
  type KindId,
  type OAuthConnectorAuth,
  type OAuthTokens,
} from '@embassys/connector-sdk';
import type {
  Connection,
  ConnectionAttempt,
  ConnectionProduct,
  ConnectionSecrets,
  ConnectionStore,
  Id,
  ProductWindow,
} from '@embassys/storage';
import { contexts, isLockedToken, lockToken, openToken, type Bytes } from '@embassys/keys';
import * as z from 'zod';
import type { AccountLocks, AgentUnlock } from './account-locks.ts';
import type { CredentialBroker, CredentialBrokers } from './broker.ts';
import { AccessError } from './errors.ts';
import { toolsOf, type Tool } from './permissions/tools.ts';
import { SEALED } from './sealed.ts';
import type { Box, Vault } from './vault.ts';

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
/** Refresh a token this long before the provider says it expires. */
const REFRESH_MARGIN_MS = 60 * 1000;
/**
 * How long one instance holds a connection's refresh (D246), longer than a
 * provider takes to answer; a holder that dies lets the next one in after it.
 */
export const REFRESH_LEASE_MS = 30 * 1000;
/** How often an instance waiting for another's refresh looks for its tokens. */
const REFRESH_POLL_MS = 100;

/** What the owner's apps see about a connection: never its tokens. */
export interface ConnectionSummary {
  id: Id<'connection'>;
  connector: string;
  label: string;
  scopes: string[];
  status: string;
  createdAt: string;
}

/**
 * A deployment's middleware around the calls a connector makes to its
 * provider (D68): connecting, refreshing, naming the account, revoking and
 * every capability run. It gets each call as a `Request`, the fetch to pass
 * it on with, and the connector's ID, and answers in the provider's place or
 * passes it on. Calls to central and webhooks never go through it.
 */
export type ConnectorFetch = (
  request: Request,
  next: Fetch,
  connector: string,
) => Promise<Response>;

/** The fetch a connector's calls go through: `fetch`, behind the deployment's middleware when there is one. */
export function connectorFetchFor(
  fetch: Fetch,
  middleware: ConnectorFetch | undefined,
  connector: string,
): Fetch {
  if (!middleware) return fetch;
  return (input, init) => middleware(new Request(input, init), fetch, connector);
}

export interface ConnectionsOptions {
  store: ConnectionStore;
  registry: ConnectorRegistry;
  vault: Vault;
  publicUrl: string;
  fetch: Fetch;
  /** The deployment's middleware around connectors' calls to their providers (D68). */
  connectorFetch?: ConnectorFetch | undefined;
  now?: () => Date;
  /** Whether the admin turned this kind of data off: connecting every kind at once leaves it out. */
  off?: (connector: string, kind: KindId) => boolean;
  /** The deployment's credential brokers, by connector (D104); a connector without one connects itself. */
  credentials?: CredentialBrokers | undefined;
  /** Locks the accounts of people who locked theirs (D200); left out, none is. */
  locks?: AccountLocks | undefined;
}

type TokenKind = 'access' | 'refresh';

/** One kind of data on one of the owner's connections, with its connection. */
export interface OwnedProduct {
  connection: Connection;
  product: ConnectionProduct;
}

export function callbackPath(connectorId: string): string {
  // A custom connector's ID holds `@` and `/` (D208): encoded, it stays one segment.
  return `/v1/connections/${encodeURIComponent(connectorId)}/callback`;
}

function summary(row: Connection): ConnectionSummary {
  return {
    id: row.id,
    connector: row.connector,
    label: row.label,
    scopes: row.scopes,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

export class Connections {
  private readonly options: ConnectionsOptions;
  private readonly now: () => Date;
  /**
   * Each connection's latest refresh in this process, so calls made at once,
   * or after it with the same stale row, use its tokens instead of
   * refreshing again.
   */
  private readonly refreshes = new Map<string, Promise<OAuthTokens>>();
  /** The same for brokered connections: each one's latest refresh of its handle. */
  private readonly handles = new Map<string, Promise<{ handle: string; expiresAt: Date | null }>>();
  /** Sealed provider tokens, each bound to its connection. */
  private readonly sealed: {
    access: Box<string, Pick<Connection, 'ownerId' | 'connector' | 'subject'>>;
    refresh: Box<string, Pick<Connection, 'ownerId' | 'connector' | 'subject'>>;
  };

  constructor(options: ConnectionsOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.sealed = {
      access: options.vault.box(SEALED.accessToken, z.string()),
      refresh: options.vault.box(SEALED.refreshToken, z.string()),
    };
  }

  private connector(id: string): ConfiguredConnector {
    const found = this.options.registry.get(id);
    if (!found) throw new AccessError('unknown_capability', `no connector ${id}`);
    return found;
  }

  /** A connector that connects through OAuth; a device connector is connected on the device. */
  private oauth(id: string): ConfiguredConnector & { auth: OAuthConnectorAuth<unknown> } {
    const found = this.connector(id);
    const auth = oauthOf(found.definition);
    if (!auth) throw new AccessError('unknown_capability', `${id} does not connect with OAuth`);
    return { ...found, auth };
  }

  /** The kinds of data a connect for all of them asks for: every kind the admin has not turned off. */
  private kindsOn(connectorId: string): KindId[] {
    const { definition } = this.connector(connectorId);
    const kinds = definition.kinds.filter((kind) => !this.options.off?.(connectorId, kind));
    if (!kinds.length)
      throw new AccessError('unknown_capability', `every kind of data on ${connectorId} is off`);
    return kinds;
  }

  /** The deployment's credential broker for a connector, or null when the connector connects itself. */
  broker(connectorId: string): CredentialBroker | null {
    return this.options.credentials?.[connectorId] ?? null;
  }

  private redirectUri(connectorId: string): string {
    return `${this.options.publicUrl}${callbackPath(connectorId)}`;
  }

  /** Begins connecting an account; returns where to send the owner's browser. */
  async start(ownerId: Id<'user'>, connectorId: string): Promise<string> {
    return (await this.begin(ownerId, connectorId)).url;
  }

  /**
   * Begins connecting an account, for one kind of data when `kind` is given
   * (the Embassys apps connect one product at a time), and remembers where the
   * browser returns afterwards. Returns the provider's consent URL.
   */
  async begin(
    ownerId: Id<'user'>,
    connectorId: string,
    options: { kind?: KindId; returnTo?: string } = {},
  ): Promise<{ url: string; state: string; expiresIn: number }> {
    const { definition, settings, auth } = this.oauth(connectorId);
    if (options.kind && !definition.kinds.includes(options.kind))
      throw new AccessError('unknown_capability', `${connectorId} has no ${options.kind}`);
    const state = randomToken();
    const codeVerifier = randomToken(48);
    const now = this.now();
    await this.options.store.addAttempt(
      {
        state,
        ownerId,
        connector: connectorId,
        codeVerifier,
        kind: options.kind ?? null,
        returnTo: options.returnTo ?? null,
        expiresAt: new Date(now.getTime() + ATTEMPT_TTL_MS),
      },
      now,
    );
    const kinds = options.kind ? [options.kind] : this.kindsOn(connectorId);
    const broker = this.broker(connectorId);
    const url = broker
      ? await broker.authorize({
          connector: connectorId,
          ownerId,
          kinds,
          scopes: auth.scopes?.(kinds) ?? [],
          redirectUri: this.redirectUri(connectorId),
          state,
        })
      : auth.authorizeUrl({
          settings,
          redirectUri: this.redirectUri(connectorId),
          state,
          codeChallenge: await codeChallenge(codeVerifier),
          kinds,
        });
    return { url, state, expiresIn: ATTEMPT_TTL_MS / 1000 };
  }

  /** Finishes connecting after the provider redirects back with a code. */
  async complete(
    ownerId: Id<'user'>,
    connectorId: string,
    state: string,
    code: string,
  ): Promise<ConnectionSummary> {
    return (await this.finish(await this.take(ownerId, connectorId, state), code)).connection;
  }

  /** The owner's attempt with this state, usable once; refuses an unknown or expired one. */
  async take(ownerId: Id<'user'>, connectorId: string, state: string): Promise<ConnectionAttempt> {
    const attempt = await this.options.store.takeAttempt({
      state,
      ownerId,
      connector: connectorId,
    });
    if (!attempt || attempt.expiresAt < this.now()) throw new AccessError('invalid_state');
    return attempt;
  }

  /**
   * Exchanges the code of a taken attempt, checks the granted scopes and saves
   * the sealed tokens. Adds the kinds of data the attempt asked for; others
   * already on the account stay as they were.
   */
  async finish(
    attempt: ConnectionAttempt,
    code: string,
  ): Promise<{ connection: ConnectionSummary; kinds: KindId[] }> {
    const { ownerId, connector: connectorId } = attempt;
    const fetch = this.fetchFor(connectorId);
    const { definition, settings, auth } = this.oauth(connectorId);
    const kinds = attempt.kind
      ? definition.kinds.filter((kind) => kind === attempt.kind)
      : this.kindsOn(connectorId);
    const broker = this.broker(connectorId);
    if (broker) {
      const brokered = await broker.exchange({
        connector: connectorId,
        ownerId,
        kinds,
        code,
        state: attempt.state,
        redirectUri: this.redirectUri(connectorId),
      });
      // The broker reports scopes in the connector's own terms (D104).
      const refused = auth.checkScopes?.(brokered.scopes, kinds);
      if (refused) throw new AccessError('consent_incomplete', refused);
      return this.save(ownerId, connectorId, kinds, brokered.account, {
        accessToken: brokered.handle,
        refreshToken: null,
        expiresAt: brokered.expiresAt ?? null,
        scopes: brokered.scopes,
      });
    }
    const tokens = await auth.exchange(
      {
        settings,
        redirectUri: this.redirectUri(connectorId),
        code,
        codeVerifier: attempt.codeVerifier,
        now: this.now(),
      },
      fetch,
    );
    const refused = auth.checkScopes?.(tokens.scopes, kinds);
    if (refused) throw new AccessError('consent_incomplete', refused);
    const account = await auth.identify({ accessToken: tokens.accessToken }, fetch);
    return this.save(ownerId, connectorId, kinds, account, tokens);
  }

  /**
   * Saves a connected account with its sealed tokens (or a broker's handle,
   * as its access token) and the kinds of data it was connected for.
   */
  private async save(
    ownerId: Id<'user'>,
    connectorId: string,
    kinds: KindId[],
    account: { subject: string; label: string },
    tokens: OAuthTokens,
  ): Promise<{ connection: ConnectionSummary; kinds: KindId[] }> {
    const { store } = this.options;
    const key = { ownerId, connector: connectorId, subject: account.subject };
    const sealed = await this.sealTokens(key, tokens);

    // An account connected before kinds were kept gets them all first, so
    // adding one kind does not hide the others.
    await this.products(ownerId);
    // Google sends no refresh token when consent was already given; `save` keeps the old one then.
    const row = await store.save({
      ...key,
      label: account.label,
      scopes: tokens.scopes,
      ...sealed,
    });
    await store.addProducts(row.id, kinds, this.now());
    // A locked person's account is locked as it is connected, while its tokens are here anyway.
    const root = await this.options.locks?.lockedRoot(ownerId);
    if (root) await this.lockRow(row, root);
    // Connecting one kind again makes the account active, which would bring
    // back every other kind on it too, such as those an account connected
    // through a broker or brought from Envoy had. One the new consent does
    // not cover is disconnected; its permissions pause until it is connected.
    const auth = oauthOf(this.connector(connectorId).definition);
    if (auth?.checkScopes)
      for (const product of await store.products(ownerId))
        if (
          product.connectionId === row.id &&
          product.status === 'connected' &&
          !kinds.includes(product.kind) &&
          auth.checkScopes(tokens.scopes, [product.kind])
        )
          await store.updateProduct(
            { ownerId, connectionId: row.id, kind: product.kind },
            { status: 'disconnected' },
            this.now(),
          );
    return { connection: summary(row), kinds };
  }

  /**
   * Connects one of the owner's own devices (an install of the phone app) as
   * an account of a device connector, named by its owner: connecting it
   * again renames it and connects it again
   * after it was disconnected. There is no token; the account is the install.
   */
  async connectDevice(
    ownerId: Id<'user'>,
    connectorId: string,
    installId: string,
    name: string,
  ): Promise<{ connection: Connection; created: boolean }> {
    const { store } = this.options;
    const { definition } = this.connector(connectorId);
    if (!deviceOf(definition))
      throw new AccessError('unknown_capability', `${connectorId} is not a device`);
    const key = { ownerId, connector: connectorId, subject: `install:${installId}` };
    await this.products(ownerId);
    const before = await store.list(ownerId);
    const created = !before.some((r) => r.connector === connectorId && r.subject === key.subject);
    const row = await store.save({
      ...key,
      label: name,
      scopes: [],
      accessToken: await this.sealed.access.seal('', key),
      refreshToken: null,
      expiresAt: null,
    });
    await store.addProducts(row.id, definition.kinds, this.now());
    return { connection: row, created };
  }

  /**
   * Connects an account of an API key connector with the key its owner typed
   * in: the provider names the account with the key (a key it refuses is
   * `reconnect_required`), and the key is sealed and kept as an access token
   * that never expires. Connecting the same account again replaces its key.
   */
  async connectKey(
    ownerId: Id<'user'>,
    connectorId: string,
    key: string,
  ): Promise<{ connection: ConnectionSummary; kinds: KindId[] }> {
    const { definition } = this.connector(connectorId);
    const auth = apiKeyOf(definition);
    if (!auth)
      throw new AccessError('unknown_capability', `${connectorId} does not connect with a key`);
    const kinds = this.kindsOn(connectorId);
    const account = await auth.identify({ key }, this.fetchFor(connectorId));
    return this.save(ownerId, connectorId, kinds, account, {
      accessToken: key,
      refreshToken: null,
      expiresAt: null,
      scopes: [],
    });
  }

  /** Renames one of the owner's device accounts; null when it is not one. */
  async renameDevice(ownerId: Id<'user'>, id: string, name: string): Promise<Connection | null> {
    const { store } = this.options;
    const row = (await store.list(ownerId)).find((r) => r.id === id);
    const definition = row && this.options.registry.get(row.connector)?.definition;
    if (!row || !definition || !deviceOf(definition)) return null;
    const tokens = await this.secrets(row);
    return store.save({
      ownerId,
      connector: row.connector,
      subject: row.subject,
      label: name,
      scopes: row.scopes,
      ...tokens,
      expiresAt: row.expiresAt,
    });
  }

  /** The install a device account is, or null for any other account. */
  static installOf(row: Pick<Connection, 'subject'>): string | null {
    return row.subject.startsWith('install:') ? row.subject.slice('install:'.length) : null;
  }

  async list(ownerId: Id<'user'>): Promise<ConnectionSummary[]> {
    return (await this.options.store.list(ownerId)).map(summary);
  }

  /**
   * The kinds of data on each of the owner's connections, oldest first. A
   * connection made before kinds were kept gets every kind its connector has.
   */
  async products(ownerId: Id<'user'>): Promise<OwnedProduct[]> {
    const { store, registry } = this.options;
    const rows = await store.list(ownerId);
    let products = await store.products(ownerId);
    const bare = rows.filter((row) => !products.some((p) => p.connectionId === row.id));
    if (bare.length) {
      for (const row of bare)
        await store.addProducts(
          row.id,
          registry.get(row.connector)?.definition.kinds ?? [],
          row.createdAt,
        );
      products = await store.products(ownerId);
    }
    return products.flatMap((product) => {
      const connection = rows.find((row) => row.id === product.connectionId);
      return connection ? [{ connection, product }] : [];
    });
  }

  /**
   * The tools of each kind of data on the owner's connections (D263), as
   * each account's own connector has them, oldest connection first.
   */
  async tools(ownerId: Id<'user'>): Promise<(OwnedProduct & { tools: Tool[] })[]> {
    const { registry } = this.options;
    return (await this.products(ownerId)).map(({ connection, product }) => ({
      connection,
      product,
      tools: (registry.get(connection.connector)?.definition.capabilities ?? [])
        .filter((c) => c.kind === product.kind)
        .flatMap(toolsOf),
    }));
  }

  /**
   * The search windows on the owner's connections for one kind of data
   * (D249), by connection, only where one is set.
   */
  async windows(ownerId: Id<'user'>, kind: string): Promise<Map<Id<'connection'>, ProductWindow>> {
    const found = new Map<Id<'connection'>, ProductWindow>();
    for (const product of await this.options.store.products(ownerId))
      if (product.kind === kind && product.searchWindow)
        found.set(product.connectionId, product.searchWindow);
    return found;
  }

  /**
   * Sets or takes off (null) the window one kind of data on one of the
   * owner's connections keeps to (D249); null when there is no such kind.
   */
  async setWindow(
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    kind: string,
    window: ProductWindow | null,
  ): Promise<ConnectionProduct | null> {
    await this.products(ownerId);
    return this.options.store.updateProduct(
      { ownerId, connectionId, kind },
      { searchWindow: window },
      this.now(),
    );
  }

  /** Whether anyone can connect an account for a capability: a configured connector serves it. */
  connectable(capabilityId: string): boolean {
    return this.options.registry.serving(capabilityId).length > 0;
  }

  /**
   * The owner's connections whose connector serves a capability and whose
   * kind of data for it is connected, not disconnected: active ones, or with
   * `includeInactive` also those that need reconnecting.
   */
  async serving(
    ownerId: Id<'user'>,
    capabilityId: string,
    options: { includeInactive?: boolean } = {},
  ): Promise<Connection[]> {
    const { registry } = this.options;
    const connectors = new Set(registry.serving(capabilityId).map((c) => c.definition.id));
    const kind = registry.capabilities().get(capabilityId)?.kind;
    const found: Connection[] = [];
    for (const { connection, product } of await this.products(ownerId)) {
      if (product.kind !== kind || product.status !== 'connected') continue;
      if (!connectors.has(connection.connector)) continue;
      if (options.includeInactive || connection.status === 'active') found.push(connection);
    }
    return found;
  }

  /**
   * Disconnects one kind of data on a connection; its permissions stay and
   * pause. Once no kind is left connected, the provider's consent is revoked,
   * since providers cannot take back part of it. Null when there is none.
   */
  async disconnect(
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    kind: string,
  ): Promise<{ product: ConnectionProduct; revoked: boolean } | null> {
    const { store } = this.options;
    const product = await store.updateProduct(
      { ownerId, connectionId, kind },
      { status: 'disconnected' },
      this.now(),
    );
    if (!product) return null;
    const mine = await this.products(ownerId);
    const row = mine.find((p) => p.connection.id === connectionId)?.connection;
    const others = mine.filter(
      (p) => p.connection.id === connectionId && p.product.status === 'connected',
    );
    if (!row || others.length) return { product, revoked: false };
    return { product, revoked: await this.revoke(row) };
  }

  /**
   * Removes one kind of data from a connection, and the connection itself
   * (revoking its consent) once it has none left. Null when there is none.
   */
  async removeKind(
    ownerId: Id<'user'>,
    connectionId: Id<'connection'>,
    kind: string,
  ): Promise<{ product: ConnectionProduct; deleted: boolean } | null> {
    // Kinds of a connection made before they were kept are written first.
    await this.products(ownerId);
    const product = await this.options.store.removeProduct({ ownerId, connectionId, kind });
    if (!product) return null;
    const left = (await this.options.store.products(ownerId)).some(
      (p) => p.connectionId === connectionId,
    );
    return { product, deleted: left ? false : await this.remove(ownerId, connectionId) };
  }

  /** Disconnects an account, revoking its consent at the provider when possible. */
  async remove(ownerId: Id<'user'>, id: Id<'connection'>): Promise<boolean> {
    // Its tokens are read first, while the row is there, to revoke it after.
    const tokens = await this.options.store.secrets(id);
    const row = await this.options.store.remove(ownerId, id);
    if (!row) return false;
    await this.revoke(row, tokens);
    return true;
  }

  /**
   * Removes every account of an owner whose Embassy account is being deleted,
   * revoking each one's consent at the provider as `remove` does, so nothing
   * at the provider outlives the person here. An account whose revoke fails
   * is still removed.
   */
  async removeAll(ownerId: Id<'user'>): Promise<void> {
    for (const row of await this.options.store.list(ownerId)) {
      try {
        await this.remove(ownerId, row.id);
      } catch (error) {
        console.warn(
          'revoke failed',
          row.connector,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  /**
   * Revokes the account's consent at the provider; false when it cannot or
   * did not. A locked account's tokens do not open without a key, so its
   * consent is left for the owner to revoke at the provider.
   */
  private async revoke(row: Connection, secrets?: ConnectionSecrets | null): Promise<boolean> {
    try {
      return await this.revokeOpened(row, secrets);
    } catch (error) {
      if (error instanceof AccessError && error.reason === 'account_locked') return false;
      throw error;
    }
  }

  private async revokeOpened(row: Connection, secrets?: ConnectionSecrets | null) {
    const fetch = this.fetchFor(row.connector);
    const definition = this.options.registry.get(row.connector)?.definition;
    const auth = definition ? oauthOf(definition) : null;
    const broker = this.broker(row.connector);
    if (broker) {
      const input = {
        connector: row.connector,
        ownerId: row.ownerId,
        // A removed account's handle as it was kept: it is not refreshed to be revoked.
        handle: secrets
          ? await this.openStored(row, secrets.accessToken, 'access', () => this.lockedKey(row))
          : await this.handle(row),
      };
      return broker.revoke(input).then(
        () => true,
        (error: unknown) => {
          console.warn(
            'revoke failed',
            row.connector,
            error instanceof Error ? error.message : error,
          );
          return false;
        },
      );
    }
    if (auth?.revoke) {
      const tokens = secrets ?? (await this.secrets(row));
      const key = () => this.lockedKey(row);
      const token = tokens.refreshToken
        ? await this.openStored(row, tokens.refreshToken, 'refresh', key)
        : await this.openStored(row, tokens.accessToken, 'access', key);
      return auth.revoke({ token }, fetch).then(
        () => true,
        (error: unknown) => {
          // The local change stands either way; the owner can revoke at the provider.
          console.warn(
            'revoke failed',
            row.connector,
            error instanceof Error ? error.message : error,
          );
          return false;
        },
      );
    }
    return false;
  }

  /** A review has no agent token. A protected write must wait for the agent. */
  async isLocked(id: Id<'connection'>): Promise<boolean> {
    return this.options.locks?.isLocked(id) ?? false;
  }

  /** Verify access before claiming a protected write or spending a one-time permission. */
  async checkUnlock(row: Connection, unlock: AgentUnlock | undefined): Promise<void> {
    const { locks } = this.options;
    if (locks && (await locks.isLocked(row.id))) await locks.keyFor(row, unlock);
  }

  /** The fetch a connector's calls to its provider go through. */
  private fetchFor(connector: string): Fetch {
    return connectorFetchFor(this.options.fetch, this.options.connectorFetch, connector);
  }

  /**
   * The connection's sealed tokens, read only here, where the provider is
   * called (D117): the row everyone else reads carries none.
   */
  private async secrets(row: Connection): Promise<ConnectionSecrets> {
    const tokens = await this.options.store.secrets(row.id);
    if (!tokens) throw new AccessError('not_connected', row.connector);
    return tokens;
  }

  /**
   * A usable access token for the connection, refreshing it when it is about
   * to expire. A locked account's opens only with the calling agent's key
   * (`unlock`), and only then may a refresh another call made be shared.
   */
  async accessToken(row: Connection, unlock?: AgentUnlock): Promise<string> {
    const fresh = (expiresAt: Date | null) =>
      !expiresAt || expiresAt.getTime() - REFRESH_MARGIN_MS > this.now().getTime();
    const tokens = await this.secrets(row);
    const key = await this.keyOf(row, tokens.accessToken, unlock);
    if (fresh(row.expiresAt) || !tokens.refreshToken)
      return this.openStored(row, tokens.accessToken, 'access', () => key!);
    const latest = this.refreshes.get(row.id);
    if (latest) {
      const tokens = await latest;
      if (fresh(tokens.expiresAt)) return tokens.accessToken;
    }
    const refreshing = this.refresh(row, tokens, key);
    this.refreshes.set(row.id, refreshing);
    refreshing.catch(() => {
      if (this.refreshes.get(row.id) === refreshing) this.refreshes.delete(row.id);
    });
    return (await refreshing).accessToken;
  }

  /**
   * The broker's handle for a brokered connection (D104), asking the broker
   * again once the time it gave has passed. Calls made at once share one refresh.
   */
  async handle(row: Connection, unlock?: AgentUnlock): Promise<string> {
    const broker = this.broker(row.connector);
    const due = (expiresAt: Date | null) =>
      broker?.refresh !== undefined && expiresAt !== null && expiresAt <= this.now();
    const stored = (await this.secrets(row)).accessToken;
    const key = await this.keyOf(row, stored, unlock);
    if (!due(row.expiresAt)) return this.openStored(row, stored, 'access', () => key!);
    const latest = this.handles.get(row.id);
    if (latest) {
      const fresh = await latest;
      if (!due(fresh.expiresAt)) return fresh.handle;
    }
    const refreshing = this.refreshHandle(row, broker!, key);
    this.handles.set(row.id, refreshing);
    refreshing.catch(() => {
      if (this.handles.get(row.id) === refreshing) this.handles.delete(row.id);
    });
    return (await refreshing).handle;
  }

  /**
   * Locks the owner's accounts from now on (D200): each connected account
   * gets a key of its own, and its tokens are locked with it. One locked
   * already is left as it is. `root_missing` without a secret set up.
   */
  async lock(ownerId: Id<'user'>): Promise<number> {
    const root = await this.options.locks!.markLocked(ownerId);
    let locked = 0;
    for (const row of await this.options.store.list(ownerId)) {
      const tokens = await this.options.store.secrets(row.id);
      if (!tokens || isLockedToken(await this.sealed.access.open(tokens.accessToken, row)))
        continue;
      if (await this.lockRow(row, root)) locked++;
    }
    return locked;
  }

  /**
   * Locks one account with a new key, its tokens with it, replacing any key
   * it had: a refresh token an earlier key locked does not open, so it is
   * dropped. A device's account has no token, so it is not locked.
   */
  private async lockRow(row: Connection, root: { lockPublicKey: string }): Promise<boolean> {
    const definition = this.options.registry.get(row.connector)?.definition;
    if (Connections.installOf(row) !== null || (definition && deviceOf(definition))) return false;
    const tokens = await this.options.store.secrets(row.id);
    if (!tokens) return false;
    const access = await this.sealed.access.open(tokens.accessToken, row);
    const refresh = tokens.refreshToken
      ? await this.sealed.refresh.open(tokens.refreshToken, row)
      : null;
    if (isLockedToken(access)) return false;
    const { key, accountKey, copies } = await this.options.locks!.newKey(row, root);
    const sealed = await this.sealTokens(
      row,
      {
        accessToken: access,
        refreshToken: refresh && !isLockedToken(refresh) ? refresh : null,
        expiresAt: row.expiresAt,
        scopes: row.scopes,
      },
      key,
    );
    await this.options.locks!.lockAccount({
      connectionId: row.id,
      accountKey,
      copies,
      tokens: { accessToken: sealed.accessToken, refreshToken: sealed.refreshToken },
    });
    return true;
  }

  /** The key a stored token is locked with, for this call; null when it is not locked. */
  private async keyOf(
    row: Connection,
    stored: string,
    unlock: AgentUnlock | undefined,
  ): Promise<Bytes | null> {
    if (!isLockedToken(await this.sealed.access.open(stored, row))) return null;
    if (!this.options.locks) throw new AccessError('account_locked', row.label);
    return this.options.locks.keyFor(row, unlock);
  }

  /** A locked account's key with no agent's: none opens it. */
  private lockedKey(row: Connection): Bytes {
    throw new AccessError('account_locked', row.label);
  }

  /** A stored token, opened from the vault and, when locked, with its account's key. */
  private async openStored(
    row: Connection,
    stored: string,
    kind: TokenKind,
    key: () => Bytes,
  ): Promise<string> {
    const value = await this.sealed[kind].open(stored, row);
    return isLockedToken(value) ? openToken(key(), value, contexts.token(row, kind)) : value;
  }

  private async refreshHandle(row: Connection, broker: CredentialBroker, key: Bytes | null) {
    const { store } = this.options;
    const handle = await this.openStored(
      row,
      (await this.secrets(row)).accessToken,
      'access',
      () => key!,
    );
    let grant;
    try {
      grant = await broker.refresh!({ connector: row.connector, ownerId: row.ownerId, handle });
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === 'reconnect_required')
        await store.setStatus(row.id, 'reconnect_required');
      throw error;
    }
    const next = grant.handle ?? handle;
    const expiresAt = grant.expiresAt ?? null;
    await store.updateTokens(row.id, {
      ...(await this.sealTokens(
        row,
        { accessToken: next, refreshToken: null, expiresAt, scopes: grant.scopes },
        key,
      )),
      scopes: grant.scopes,
    });
    return { handle: next, expiresAt };
  }

  /**
   * Refreshes the connection's tokens once across every instance (D246):
   * whoever takes the connection's lease calls the provider, and anyone
   * else waits for the tokens it writes instead of spending the same
   * refresh token, which a provider that rotates them would refuse the
   * second time. Tokens refreshed since `stored` was read are used as they
   * are, and new ones are written only over the access token `stored` holds,
   * so a refresh never overwrites a newer one.
   */
  private async refresh(
    row: Connection,
    stored: ConnectionSecrets,
    key: Bytes | null,
  ): Promise<OAuthTokens> {
    const { store } = this.options;
    const holder = crypto.randomUUID();
    for (let waited = 0; ; waited += REFRESH_POLL_MS) {
      const at = this.now();
      if (await store.leaseRefresh(row.id, holder, new Date(at.getTime() + REFRESH_LEASE_MS), at))
        break;
      // Someone else's lease runs out on its own; past twice its length, give up for now.
      if (waited > 2 * REFRESH_LEASE_MS) throw new ConnectorError('temporarily_unavailable');
      await new Promise((resolve) => setTimeout(resolve, REFRESH_POLL_MS));
      const theirs = await this.refreshedSince(row, stored, key);
      if (theirs) return theirs;
    }
    try {
      // Refreshed between this call's read and its lease: those are the newest.
      const theirs = await this.refreshedSince(row, stored, key);
      if (theirs) return theirs;
      const fetch = this.fetchFor(row.connector);
      const { settings, auth } = this.oauth(row.connector);
      let tokens: OAuthTokens;
      try {
        tokens = await auth.refresh(
          {
            settings,
            refreshToken: await this.openStored(row, stored.refreshToken!, 'refresh', () => key!),
            now: this.now(),
          },
          fetch,
        );
      } catch (error) {
        if (error instanceof ConnectorError && error.reason === 'reconnect_required') {
          // Refused because someone else's refresh spent this token: theirs stand.
          const theirs = await this.refreshedSince(row, stored, key);
          if (theirs) return theirs;
          await store.setStatus(row.id, 'reconnect_required');
        }
        throw error;
      }
      const sealed = await this.sealTokens(row, tokens, key);
      if (
        await store.updateTokens(
          row.id,
          { ...sealed, scopes: tokens.scopes },
          { accessToken: stored.accessToken },
        )
      )
        return tokens;
      // Newer tokens were written meanwhile (a lease that ran out): they stand.
      return (await this.refreshedSince(row, stored, key)) ?? tokens;
    } finally {
      await store.releaseRefresh(row.id, holder).catch(() => undefined);
    }
  }

  /**
   * The connection's tokens as stored now, when another refresh replaced the
   * ones in `stored` or they are not about to expire after all (the caller's
   * row was older than the store); null when they still need refreshing.
   */
  private async refreshedSince(
    row: Connection,
    stored: ConnectionSecrets,
    key: Bytes | null,
  ): Promise<OAuthTokens | null> {
    const latest = await this.secrets(row);
    const current = await this.options.store.get(row.id);
    const fresh =
      !current?.expiresAt || current.expiresAt.getTime() - REFRESH_MARGIN_MS > this.now().getTime();
    if (latest.accessToken === stored.accessToken && !fresh) return null;
    return {
      accessToken: await this.openStored(row, latest.accessToken, 'access', () => key!),
      refreshToken: null,
      expiresAt: current?.expiresAt ?? null,
      scopes: current?.scopes ?? row.scopes,
    };
  }

  /** Tokens sealed by the vault, and first locked with the account's key when it has one (Row A). */
  private async sealTokens(
    account: { ownerId: Id<'user'>; connector: string; subject: string },
    tokens: OAuthTokens,
    key?: Bytes | null,
  ) {
    const seal = async (token: string, kind: TokenKind) =>
      this.sealed[kind].seal(
        key ? await lockToken(key, token, contexts.token(account, kind)) : token,
        account,
      );
    return {
      accessToken: await seal(tokens.accessToken, 'access'),
      refreshToken: tokens.refreshToken ? await seal(tokens.refreshToken, 'refresh') : null,
      expiresAt: tokens.expiresAt,
    };
  }
}

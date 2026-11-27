/** Accounts people connect, the kinds of data on each, and connect flows in progress. */
import type { Id } from './ids.ts';

/**
 * A provider account an owner connected: what it is, never its tokens, which
 * only `ConnectionStore.secrets` reads (D117).
 */
export interface Connection {
  id: Id<'connection'>;
  ownerId: Id<'user'>;
  connector: string;
  /** The provider's stable account ID. */
  subject: string;
  /** Display text, usually the account's email address. */
  label: string;
  scopes: string[];
  /** When the access token expires, as the provider said. */
  expiresAt: Date | null;
  status: ConnectionStatus;
  createdAt: Date;
  updatedAt: Date;
}

/** A connection's tokens, sealed by the vault before they get here; for the code that calls the provider. */
export interface ConnectionSecrets {
  accessToken: string;
  refreshToken: string | null;
}

/** `reconnect_required` after the provider refused the connection's tokens. */
export type ConnectionStatus = 'active' | 'reconnect_required';

/** The fields that identify a connected account. */
export interface AccountKey {
  ownerId: Id<'user'>;
  connector: string;
  subject: string;
}

export interface SaveConnection extends AccountKey {
  label: string;
  scopes: string[];
  accessToken: string;
  /** Null keeps the stored refresh token (providers omit it on repeat consent). */
  refreshToken: string | null;
  expiresAt: Date | null;
}

export interface TokenUpdate {
  accessToken: string;
  expiresAt: Date | null;
  /** Omitted or null keeps the stored refresh token. */
  refreshToken?: string | null;
  /** Omitted or empty keeps the stored scopes. */
  scopes?: string[];
}

/** An OAuth connect flow in progress, keyed by its `state`. */
export interface ConnectionAttempt {
  state: string;
  ownerId: Id<'user'>;
  connector: string;
  codeVerifier: string;
  /** The one kind of data asked for; null asks for all of the connector's. */
  kind: string | null;
  /** Where the browser returns once connected, for the phone apps; null for Embassy's pages. */
  returnTo: string | null;
  expiresAt: Date;
}

export interface ConnectionStore {
  /** Stores a new attempt, first deleting attempts that expired before `now`. */
  addAttempt(attempt: ConnectionAttempt, now: Date): Promise<void>;
  /**
   * Deletes and returns the attempt with this state, owner and connector, so
   * each attempt is usable once. Returns it even when expired; the caller checks.
   */
  takeAttempt(key: {
    state: string;
    ownerId: Id<'user'>;
    connector: string;
  }): Promise<ConnectionAttempt | null>;
  /** Inserts the account, or updates it and sets it `active` when it is already connected. */
  save(connection: SaveConnection): Promise<Connection>;
  /** One connection by its ID, whoever owns it, or only when `ownerId` owns it. */
  get(id: Id<'connection'>, ownerId?: Id<'user'>): Promise<Connection | null>;
  /** The owner's connections, oldest first, optionally only those with one status. */
  list(ownerId: Id<'user'>, filter?: { status?: ConnectionStatus }): Promise<Connection[]>;
  /** Deletes the owner's connection and returns it; null when there is none. */
  remove(ownerId: Id<'user'>, id: Id<'connection'>): Promise<Connection | null>;
  /** The connection's sealed tokens, read only where the provider is called; null when there is none. */
  secrets(id: Id<'connection'>): Promise<ConnectionSecrets | null>;
  /**
   * Writes refreshed tokens. With `expect`, only while the stored access
   * token is still `expect.accessToken` (as sealed), so a refresh never
   * overwrites a newer one another instance wrote (D246); false when it
   * was not, or there is no such connection.
   */
  updateTokens(
    id: Id<'connection'>,
    update: TokenUpdate,
    expect?: { accessToken: string },
  ): Promise<boolean>;
  /**
   * Holds the connection's refresh for `holder` until `until` (D246),
   * unless another holder's lease is still running at `now`: true when
   * taken (or already this holder's), false when someone else holds it or
   * there is no such connection.
   */
  leaseRefresh(id: Id<'connection'>, holder: string, until: Date, now: Date): Promise<boolean>;
  /** Ends `holder`'s lease on the connection's refresh; nothing when another holds it. */
  releaseRefresh(id: Id<'connection'>, holder: string): Promise<void>;
  setStatus(id: Id<'connection'>, status: ConnectionStatus): Promise<void>;
  /**
   * The kinds of data on every connection of the owner's, oldest first; at
   * the same time, by connection (in the order they were made), then kind.
   */
  products(ownerId: Id<'user'>): Promise<ConnectionProduct[]>;
  /** Connects these kinds on a connection, reconnecting any that were disconnected. */
  addProducts(connectionId: Id<'connection'>, kinds: string[], now: Date): Promise<void>;
  /** Changes one kind on one of the owner's connections; null when there is none. */
  updateProduct(
    key: ProductKey,
    change: ProductChange,
    now: Date,
  ): Promise<ConnectionProduct | null>;
  /** Deletes one kind from one of the owner's connections and returns it; null when there is none. */
  removeProduct(key: ProductKey): Promise<ConnectionProduct | null>;
}

export type ProductStatus = 'connected' | 'disconnected';

/**
 * The time a kind of data's searches keep to (D249): each end a day
 * (`YYYY-MM-DD`), a period from today (`-P6M`, `P1Y`) or null for open, as
 * `SearchWindow` in `@embassys/connector-sdk`.
 */
export interface ProductWindow {
  from: string | null;
  to: string | null;
}

/** What `updateProduct` changes; a field left out stays as it is. */
export interface ProductChange {
  status?: ProductStatus;
  visibleOnProfile?: boolean;
  /** Null takes the window off. */
  searchWindow?: ProductWindow | null;
}

/** A stored window as read: one of the right shape, else none. */
export function productWindow(value: unknown): ProductWindow | null {
  if (typeof value !== 'object' || value === null) return null;
  const { from, to } = value as Record<string, unknown>;
  const end = (v: unknown) => v === null || typeof v === 'string';
  if (!end(from) || !end(to)) return null;
  if (from === null && to === null) return null;
  return { from: from as string | null, to: to as string | null };
}

/**
 * One kind of data an owner connected on an account, such as the calendar of
 * a Google account. The apps show each as its own connection.
 */
export interface ConnectionProduct {
  connectionId: Id<'connection'>;
  kind: string;
  status: ProductStatus;
  visibleOnProfile: boolean;
  /** The time its searches keep to; null when they keep to none (D249). */
  searchWindow: ProductWindow | null;
  createdAt: Date;
  disconnectedAt: Date | null;
}

/** Names one kind on one of an owner's connections. */
export interface ProductKey {
  ownerId: Id<'user'>;
  connectionId: Id<'connection'>;
  kind: string;
}

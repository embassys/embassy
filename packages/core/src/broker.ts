/**
 * A credential broker (D104): a deployment's own service that holds a
 * connector's accounts' credentials in Embassy's place, such as a managed
 * OAuth provider with apps of its own approved by the provider. With one
 * configured for a connector (`security.credentials` in `createEmbassy`), Embassy never asks
 * the provider for a token: connecting sends the browser where the broker
 * says and hands it the callback, Embassy keeps only the broker's opaque
 * handle (sealed, as it seals tokens), and every call a run makes to the
 * provider is signed by the broker. Without one, the connector's own OAuth
 * flow runs as before.
 *
 * A broker reports an account's scopes in the connector's own terms (those
 * its `scopes` asks for, which its `checkScopes` reads), so the connector
 * needs no notion of a broker's wider ones. It fails as a connector does,
 * with a `ConnectorError`: `reconnect_required` marks the connection to be
 * connected again.
 */
import type { Id } from '@embassys/storage';
import type { AccountIdentity, Fetch, KindId } from '@embassys/connector-sdk';

/** What a broker is told about one account. */
export interface BrokeredHandle {
  /** The connector, such as `google`. */
  connector: string;
  /** The person the account is connected for. */
  ownerId: Id<'user'>;
  /** What the broker gave for the account at the exchange or a refresh. */
  handle: string;
}

export interface BrokerAuthorizeInput {
  connector: string;
  ownerId: Id<'user'>;
  /** The kinds of data to connect: one a person picked in the app, or every one the admin left on. */
  kinds: KindId[];
  /** What the connector itself would ask the provider for these kinds (`OAuthConnectorAuth.scopes`). */
  scopes: string[];
  /**
   * Embassy's callback for the connector. The browser must come back here
   * with `state` and a `code` the broker's `exchange` takes, or an `error`.
   */
  redirectUri: string;
  /** Binds the attempt to the person who started it; given back unchanged. */
  state: string;
}

export interface BrokerExchangeInput {
  connector: string;
  ownerId: Id<'user'>;
  kinds: KindId[];
  /** The `code` the callback came back with, as the broker put it there. */
  code: string;
  state: string;
  redirectUri: string;
}

/** An account the broker connected. */
export interface BrokeredAccount {
  /** Who it is: the provider's stable account ID and a label (the email address). */
  account: AccountIdentity;
  /** What the account allows, in the connector's own terms. */
  scopes: string[];
  /** The broker's opaque reference to the account's credentials; never a token Embassy can use. */
  handle: string;
  /** When to ask the broker again (`refresh`); left out or null, never. */
  expiresAt?: Date | null;
}

/** What a refresh reports. */
export interface BrokeredGrant {
  scopes: string[];
  /** A new handle, when the broker replaces it. */
  handle?: string;
  expiresAt?: Date | null;
}

export interface CredentialBroker {
  /** Where to send the person's browser to connect an account. */
  authorize(input: BrokerAuthorizeInput): Promise<string>;
  /** Connects the account the callback names, and reports it with its handle. */
  exchange(input: BrokerExchangeInput): Promise<BrokeredAccount>;
  /**
   * Called once an account's `expiresAt` has passed: confirms it still holds,
   * with its scopes now. Left out, an account with an `expiresAt` is never refreshed.
   */
  refresh?(input: BrokeredHandle): Promise<BrokeredGrant>;
  /** Ends the account's consent once its last kind of data is disconnected or it is removed. */
  revoke(input: BrokeredHandle): Promise<void>;
  /**
   * Sends one call a capability makes to the provider for this account, as
   * `RunContext.http` or `RunContext.fetch` made it (any body, JSON or not),
   * signed with the account's credentials: it may add a header and pass the
   * request on with `next` (the platform's fetch, behind the deployment's
   * `connectorFetch`), or send it another way and answer in the provider's
   * place. The connector reads the answer as the provider's.
   */
  authenticate(
    request: Request,
    input: BrokeredHandle & {
      /** The kind of data of the capability making the call. */
      kind: KindId;
      next: Fetch;
    },
  ): Promise<Response>;
}

/** The brokers a deployment configures, by connector ID. */
export type CredentialBrokers = Readonly<Record<string, CredentialBroker>>;

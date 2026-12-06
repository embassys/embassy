/**
 * Shared types for external-provider mock servers. Each HTTP connector ships
 * a mock package (`packages/mock-<id>`) implementing `MockProvider`, so it can
 * be started on a local HTTP port, routed to through `platform.connectorFetch`,
 * and verified against the real provider during live runs.
 */

export type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

/** Middleware compatible with Embassy's `platform.connectorFetch` (D68). */
export type ConnectorFetchMiddleware = (
  request: Request,
  next: (request: Request) => Promise<Response>,
  connector: string,
) => Promise<Response>;

/** One HTTP call received by a running mock server. */
export interface RecordedRequest {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly query: string;
  readonly status: number;
  readonly endpoint: string | null;
}

/**
 * An in-memory HTTP mock for one external provider (Google, Microsoft,
 * Todoist, Echo, ...). Built on standard Web Fetch `Request`/`Response` so the
 * core logic runs anywhere and can also be mounted on `node:http`.
 */
export interface MockProvider {
  /** Connector or provider identifier (for example `google`, `microsoft`, `todoist`, `echo`). */
  readonly id: string;
  /** Real provider hostnames this mock replaces when routing requests. */
  readonly hosts: readonly string[];
  /**
   * Classifies a provider request into a stable endpoint name for parity
   * checks (for example `GET /calendar/v3/calendars/:calendarId/events`), or
   * returns null if the URL does not belong to this provider.
   */
  classify(method: string, url: URL): string | null;
  /** Handles one HTTP request. */
  fetch(request: Request): Promise<Response>;
  /** Restores all mutable in-memory state to its initial seed. */
  reset(): void;
}

export interface StartMockOptions {
  /** Interface to bind; defaults to `127.0.0.1`. */
  host?: string;
  /** Port to listen on; defaults to `0` (ephemeral OS-assigned port). */
  port?: number;
}

/** A mock provider listening on a local HTTP port. */
export interface RunningMockServer<P extends MockProvider = MockProvider> {
  readonly provider: P;
  /** Base HTTP URL of the running mock server (for example `http://127.0.0.1:54321`). */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** Every request handled since start or the last `clearRequests()`. */
  readonly requests: readonly RecordedRequest[];
  clearRequests(): void;
  /** Resets the mock's in-memory data and clears recorded requests. */
  reset(): void;
  /** A `fetch` function that forwards matching provider hosts to this server. */
  fetch: FetchLike;
  /** A `platform.connectorFetch` middleware routing this provider's hosts to this server. */
  connectorFetch: ConnectorFetchMiddleware;
  /** Stops the HTTP server. */
  close(): Promise<void>;
}

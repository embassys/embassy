/**
 * Shared types for pluggable E2E runtime targets (`node`, `cloudflare`, `docker`).
 */
import type { GoogleMockProvider } from '@embassys/mock-google';
import type { MicrosoftMockProvider } from '@embassys/mock-microsoft';
import type {
  ConnectorFetchMiddleware,
  FetchLike,
  RunningMockServer,
} from '@embassys/mock-provider';
import type { TodoistMockProvider } from '@embassys/mock-todoist';

export type E2eTargetId = 'node' | 'cloudflare' | 'docker';

export const E2E_TARGETS: readonly E2eTargetId[] = ['node', 'cloudflare', 'docker'];

export interface E2eMockSuite {
  readonly google: RunningMockServer<GoogleMockProvider>;
  readonly microsoft: RunningMockServer<MicrosoftMockProvider>;
  readonly todoist: RunningMockServer<TodoistMockProvider>;
  readonly echo: RunningMockServer;
  /** Routes matching provider hosts to the local HTTP mocks; rejects unknown external hosts. */
  readonly fetch: FetchLike;
  /** `platform.connectorFetch` middleware routing all provider hosts to the local HTTP mocks. */
  readonly connectorFetch: ConnectorFetchMiddleware;
  /** All running mock servers, for browser OAuth navigation interception. */
  readonly servers: readonly RunningMockServer[];
  /** Restores all mocks to their initial seed state and clears recorded requests. */
  reset(): void;
  /** Closes every local HTTP mock server. */
  close(): Promise<void>;
}

export interface RunningE2eTarget {
  readonly id: E2eTargetId;
  /** Origin of the running Embassy server (for example `http://127.0.0.1:54321`). */
  readonly baseUrl: string;
  /** The server's deploy secret (`EMBASSY_SECRET`). */
  readonly secret: string;
  /**
   * True when the server routes outbound provider/custom-connector HTTP calls
   * through `mocks` (`node` target). Sealed runtime targets (`cloudflare`,
   * `docker`) run server-level UI, auth, OAuth, MCP and Card Host journeys.
   */
  readonly mocksWired: boolean;
  /** Running local mock provider servers. */
  readonly mocks: E2eMockSuite;
  /** Optional helper to expire a stored connection's access token for token-refresh E2E testing. */
  expireAccessToken?(connector: string): Promise<void>;
  /** Stops the Embassy server, cleans up temp DB/containers, and stops all mock servers. */
  close(): Promise<void>;
}

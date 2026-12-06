/**
 * Default E2E runtime target: real `@embassys/server` (`createEmbassy` +
 * real built `@embassys/web` SSR/SPA + real Postgres migrations on PGlite)
 * mounted on a real `node:http` server (`127.0.0.1:0`) via `nodeHandler`,
 * with outbound provider and custom-connector calls routed over HTTP to the
 * local mock provider servers (`@embassys/mock-*`).
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Vault } from '@embassys/core';
import { nodeHandler } from '@embassys/runtime-node';
import { createEmbassy } from '@embassys/server';
import * as schema from '@embassys/storage-postgres/schema';
import { testStorage } from '@embassys/storage-postgres/testing';
import { eq } from 'drizzle-orm';
import { startE2eMocks } from './mocks.ts';
import type { RunningE2eTarget } from './types.ts';

export async function startNodeTarget(): Promise<RunningE2eTarget> {
  const secret = Vault.generateKey() + Vault.generateKey();
  const [mocks, harness] = await Promise.all([startE2eMocks(), testStorage()]);

  const embassy = await createEmbassy({
    secret,
    storage: harness.storage,
    platform: {
      connectorFetch: mocks.connectorFetch,
      publicFetch: mocks.fetch,
      fetch: mocks.fetch,
      fetchClientMetadata: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        return new Response(`unexpected client metadata fetch: ${url}`, { status: 404 });
      },
    },
    // Return `status: "waiting"` immediately in E2E instead of holding calls for 60s.
    timing: { requestWaitMs: 0 },
  });

  const server = createServer(nodeHandler({ start: async () => embassy }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    id: 'node',
    baseUrl,
    secret,
    mocksWired: true,
    mocks,
    async expireAccessToken(connector: string) {
      await harness.db
        .update(schema.connections)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.connections.connector, connector));
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
      await Promise.all([harness.close(), mocks.close()]);
    },
  };
}

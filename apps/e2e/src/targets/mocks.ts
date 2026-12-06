/**
 * Boots all local provider mock HTTP servers on ephemeral loopback ports and
 * builds a strict host router so offline E2E runs never reach the internet.
 */
import { startMockEcho } from '@embassys/mock-echo';
import { startMockGoogle } from '@embassys/mock-google';
import { startMockMicrosoft } from '@embassys/mock-microsoft';
import { routeToMocks } from '@embassys/mock-provider';
import { startMockTodoist } from '@embassys/mock-todoist';
import type { E2eMockSuite } from './types.ts';

export async function startE2eMocks(): Promise<E2eMockSuite> {
  const [google, microsoft, todoist, echo] = await Promise.all([
    startMockGoogle(),
    startMockMicrosoft(),
    startMockTodoist(),
    startMockEcho(),
  ]);
  const servers = [google, microsoft, todoist, echo] as const;
  const router = routeToMocks(servers, { strict: true });

  return {
    google,
    microsoft,
    todoist,
    echo,
    fetch: router.fetch,
    connectorFetch: router.connectorFetch,
    servers,
    reset() {
      for (const server of servers) server.reset();
    },
    async close() {
      await Promise.all(servers.map((server) => server.close()));
    },
  };
}

/**
 * In-memory HTTP echo mock matching Postman Echo's `/get` and `/post` wire
 * format for offline custom connector tests (`@embassys/connector-manifest`).
 */
import {
  json,
  originalHost,
  startMockServer,
  type MockProvider,
  type RunningMockServer,
  type StartMockOptions,
} from '@embassys/mock-provider';

export const ECHO_MOCK_HOSTS = ['postman-echo.com'] as const;

export function classifyEchoEndpoint(method: string, url: URL): string | null {
  if (url.host.toLowerCase() !== 'postman-echo.com') return null;
  if (url.pathname === '/get' || url.pathname === '/post') return `${method} ${url.pathname}`;
  return `${method} ${url.pathname}`;
}

export interface MockEchoOptions {
  /** Additional hostnames this echo server should answer for when routed. */
  hosts?: readonly string[];
}

export function createMockEcho(options: MockEchoOptions = {}): MockProvider {
  const hosts = options.hosts ?? ECHO_MOCK_HOSTS;
  return {
    id: 'echo',
    hosts,
    classify: classifyEchoEndpoint,
    reset() {
      // Stateless.
    },
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const args: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) args[k] = v;
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const host = originalHost(request);
      const logicalUrl = `https://${host}${url.pathname}${url.search}`;
      if (url.pathname === '/get' && request.method === 'GET') {
        return json({ args, headers, url: logicalUrl });
      }
      if (url.pathname === '/post' && request.method === 'POST') {
        const raw = await request.text();
        let data: unknown = raw;
        if (request.headers.get('content-type')?.includes('json') && raw.trim()) {
          try {
            data = JSON.parse(raw);
          } catch {
            // Keep raw text when invalid JSON.
          }
        }
        return json({ args, data, headers, url: logicalUrl });
      }
      return json({ error: 'not_found' }, 404);
    },
  };
}

export function startMockEcho(
  options: MockEchoOptions & StartMockOptions = {},
): Promise<RunningMockServer> {
  return startMockServer(createMockEcho(options), options);
}

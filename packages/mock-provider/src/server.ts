/**
 * Mounts any `MockProvider` on a real local `node:http` server, routes real
 * provider URLs to running mocks (for `testContext` and `platform.connectorFetch`),
 * and provides a standalone CLI runner (`serveMockCli`) so any mock package can
 * be brought up on demand.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ConnectorFetchMiddleware,
  FetchLike,
  MockProvider,
  RecordedRequest,
  RunningMockServer,
  StartMockOptions,
} from './types.ts';

/** Header carrying the real provider hostname when a request is routed to localhost. */
export const MOCK_ORIGINAL_HOST_HEADER = 'x-embassy-mock-host';

/** The real provider hostname for a request (preserved across localhost routing). */
export function originalHost(request: Request): string {
  const forwarded = request.headers.get(MOCK_ORIGINAL_HOST_HEADER);
  if (forwarded) return forwarded.toLowerCase();
  return new URL(request.url).host.toLowerCase();
}

/** Builds a JSON response. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/** Builds a plain-text or HTML response. */
export function text(
  body: string,
  status = 200,
  contentType = 'text/plain; charset=utf-8',
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType, ...headers },
  });
}

/** Builds a bodyless response (such as 202 Accepted or 204 No Content). */
export function empty(status = 204, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

/** Rewrites a request targeting a real provider host to a running local mock server URL. */
export function rewriteRequestToMock(request: Request, targetBaseUrl: string): Request {
  const incoming = new URL(request.url);
  const target = new URL(targetBaseUrl);
  const rewritten = new URL(incoming.pathname + incoming.search, target);
  const headers = new Headers(request.headers);
  if (!headers.has(MOCK_ORIGINAL_HOST_HEADER)) {
    headers.set(MOCK_ORIGINAL_HOST_HEADER, incoming.host.toLowerCase());
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    redirect: 'manual',
    ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
  };
  return new Request(rewritten, init);
}

async function toWebRequest(req: IncomingMessage, baseUrl: string): Promise<Request> {
  const url = new URL(req.url ?? '/', baseUrl);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const body = Buffer.concat(chunks);
  return new Request(url, {
    method,
    headers,
    ...(body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
  });
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'transfer-encoding') return;
    res.setHeader(key, value);
  });
  if (!response.body || response.status === 204 || response.status === 304) {
    res.end();
    return;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  res.end(bytes);
}

/**
 * Starts a real local HTTP server backed by `provider`.
 * Defaults to `127.0.0.1` on an ephemeral port (`0`).
 */
export async function startMockServer<P extends MockProvider>(
  provider: P,
  options: StartMockOptions = {},
): Promise<RunningMockServer<P>> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const requests: RecordedRequest[] = [];
  let baseUrl = '';

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const webReq = await toWebRequest(req, baseUrl);
        const url = new URL(webReq.url);
        const logicalHost = originalHost(webReq);
        const logicalUrl = new URL(url.pathname + url.search, `https://${logicalHost}`);
        const response = await provider.fetch(webReq);
        requests.push({
          method: webReq.method,
          host: logicalHost,
          path: url.pathname,
          query: url.search,
          status: response.status,
          endpoint: provider.classify(webReq.method, logicalUrl),
        });
        await writeWebResponse(res, response);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'mock_internal_error', message }));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  baseUrl = `http://${host}:${port}`;

  const routed = routeToMocks([{ provider, url: baseUrl }]);

  return {
    provider,
    url: baseUrl,
    host,
    port,
    requests,
    clearRequests() {
      requests.length = 0;
    },
    reset() {
      provider.reset();
      requests.length = 0;
    },
    fetch: routed.fetch,
    connectorFetch: routed.connectorFetch,
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * Combines one or more running mock servers into a single `fetch` and
 * `platform.connectorFetch` middleware. Requests whose hostname matches a
 * mock's `hosts` are routed over HTTP to that mock server; other requests pass
 * through to `fallback` (or fail loudly when `strict: true`).
 */
export function routeToMocks(
  servers: readonly Pick<RunningMockServer, 'provider' | 'url'>[],
  options: { fallback?: FetchLike; strict?: boolean } = {},
): {
  fetch: FetchLike;
  connectorFetch: ConnectorFetchMiddleware;
} {
  const byHost = new Map<string, string>();
  for (const server of servers) {
    for (const host of server.provider.hosts) {
      byHost.set(host.toLowerCase(), server.url);
    }
  }

  const forward = async (request: Request, next: (req: Request) => Promise<Response>) => {
    const host = new URL(request.url).host.toLowerCase();
    const target = byHost.get(host);
    if (target) {
      return globalThis.fetch(rewriteRequestToMock(request, target));
    }
    if (options.strict) {
      throw new Error(
        `No mock server registered for host "${host}" (${request.method} ${request.url})`,
      );
    }
    return next(request);
  };

  const fallback = options.fallback ?? ((input, init) => globalThis.fetch(input, init));

  return {
    fetch: async (input, init) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(input, init);
      return forward(request, (req) => fallback(req));
    },
    connectorFetch: (request, next) => forward(request, next),
  };
}

/**
 * Standalone CLI entrypoint for bringing up a mock provider server:
 *
 *   pnpm --filter @embassys/mock-google serve [--port 9101] [--host 127.0.0.1]
 */
export async function serveMockCli(
  provider: MockProvider,
  argv: readonly string[] = process.argv.slice(2),
): Promise<RunningMockServer> {
  let port = Number(process.env.PORT ?? 0);
  let host = process.env.HOST ?? '127.0.0.1';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[i + 1]!;
      i += 1;
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  const running = await startMockServer(provider, { host, port });
  console.log(
    `[mock-${provider.id}] listening on ${running.url} (hosts: ${provider.hosts.join(', ')})`,
  );
  const shutdown = () => {
    void running.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return running;
}

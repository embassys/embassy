/**
 * How a connector calls its provider: `RunContext.http`, a client that adds
 * the account's token and keeps these limits for one provider call: no
 * redirects followed, 15 seconds per attempt, an answer of at most 1 MiB
 * unless the call allows more, refused before the rest is read, and a read
 * (`GET`) tried once more when the provider fails, times out or cannot be
 * reached. A write is never tried again, and a 429 is reported with how long
 * to wait. The core builds it over the fetch every call to a provider goes
 * through (the deployment's `connectorFetch`, D68), so a connector supplies
 * only how its provider's errors read (`MapError`).
 */
import type * as z from 'zod';
import type { KeyPlacement } from './connector.ts';
import { ConnectorError } from './errors.ts';

export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

/** The limits for one provider call. */
export const TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 1_048_576;
/** How much of a failed answer is read for `MapError`. */
const MAX_ERROR_BYTES = 65_536;

/** A failed answer, read once for `MapError`. */
export interface FailedBody {
  /** Its text, at most 64 KiB; empty when it could not be read. */
  text: string;
  /** Its JSON, or null when it is not JSON. */
  json: unknown;
}

/**
 * Reads a provider's failed answer (any status but 2xx) as a `ConnectorError`
 * with a reason an assistant can act on, or null to leave it to the default
 * (`defaultError`). It must not read the response's body again.
 */
export type MapError = (response: Response, body: FailedBody) => ConnectorError | null | undefined;

/** Seconds a 429 asks to wait, from `Retry-After`: 1 to 3600, else 60. */
export function retryAfter(response: Response): number {
  const raw = response.headers.get('retry-after') ?? '';
  return /^\d+$/.test(raw) ? Math.min(3600, Math.max(1, Number(raw))) : 60;
}

/**
 * The reading every provider gets unless its `MapError` says otherwise: 401,
 * or an OAuth token endpoint's `invalid_grant`, is `reconnect_required`; 429
 * `rate_limited` with `Retry-After`; 5xx `temporarily_unavailable`; anything
 * else `upstream_error`.
 */
export function defaultError(response: Response, body: FailedBody): ConnectorError {
  const detail = `${response.status} ${body.text.slice(0, 200)}`.trim();
  const oauth =
    typeof body.json === 'object' && body.json !== null && 'error' in body.json
      ? body.json.error
      : null;
  if (response.status === 401 || oauth === 'invalid_grant')
    return new ConnectorError('reconnect_required', detail);
  if (response.status === 429)
    return new ConnectorError('rate_limited', detail, { retryAfter: retryAfter(response) });
  if (response.status >= 500) return new ConnectorError('temporarily_unavailable', detail);
  return new ConnectorError('upstream_error', detail);
}

/** One provider call. */
export interface HttpRequest {
  /** `GET` unless said; only a `GET` is tried again. */
  method?: string;
  /** Added to the URL's query; an array adds the name once per value. */
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  headers?: Record<string, string>;
  /** A body as it is, with its `content-type` in `headers`, such as a multipart upload. */
  body?: string | Uint8Array<ArrayBuffer>;
  /** A JSON body. */
  json?: unknown;
  /** A form body (`application/x-www-form-urlencoded`), as an OAuth token endpoint takes. */
  form?: Record<string, string>;
  /** The largest answer this call takes, in bytes; 1 MiB unless said. */
  maxBytes?: number;
  /** How long one attempt may take; 15 seconds unless said (a test may shorten it). */
  timeoutMs?: number;
  /** Aborts the call; the run's own signal unless said. */
  signal?: AbortSignal | null;
}

export interface JsonRequest<Schema extends z.ZodType = z.ZodType> extends HttpRequest {
  /** Checks the answer: one it does not match is `invalid_response`. */
  schema?: Schema;
  /** `'null'`: a 404 or 410 answers null, for an item that is gone. */
  gone?: 'null';
  /** Names the call in the detail of an `invalid_response`, such as `events.list`. */
  what?: string;
}

export interface HttpClient {
  /** The answer as JSON (an empty one is `{}`), checked against `schema` when given. */
  json<Schema extends z.ZodType>(
    url: string | URL,
    request: JsonRequest<Schema> & { schema: Schema; gone: 'null' },
  ): Promise<z.output<Schema> | null>;
  json<Schema extends z.ZodType>(
    url: string | URL,
    request: JsonRequest<Schema> & { schema: Schema },
  ): Promise<z.output<Schema>>;
  json(url: string | URL, request: JsonRequest & { gone: 'null' }): Promise<unknown>;
  json(url: string | URL, request?: JsonRequest): Promise<unknown>;
  /** The answer's bytes, within the same limits. */
  bytes(url: string | URL, request?: HttpRequest): Promise<Uint8Array<ArrayBuffer>>;
  /** The same client sending `Authorization: Bearer <token>`, such as a token just exchanged. */
  withBearer(token: string): HttpClient;
  /** The same client sending an API key where `placement` says, such as a key just typed in. */
  withKey(key: string, placement: KeyPlacement): HttpClient;
}

export interface HttpOptions {
  /** The fetch every call goes through; the core gives the deployment's middleware here. */
  fetch: Fetch;
  /** The account's access token, asked once per call; null sends none (a broker signs it instead). */
  token?: (() => Promise<string>) | null;
  /** Where the token goes: `Authorization: Bearer` unless an API key's placement says otherwise. */
  placement?: KeyPlacement | undefined;
  /** How this provider's errors read; `defaultError` for what it leaves. */
  mapError?: MapError | undefined;
  /** Aborts every call, unless a call gives its own. */
  signal?: AbortSignal | undefined;
}

/** The body as bytes, refused once it is longer than `maxBytes`, before reading the rest. */
async function read(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new ConnectorError('response_too_large', `over ${maxBytes} bytes`);
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** Turns a failed answer into a ConnectorError: the provider's reading, else the default. */
async function failure(response: Response, mapError: MapError | undefined) {
  const text = await read(response, MAX_ERROR_BYTES).then(
    (bytes) => new TextDecoder().decode(bytes),
    () => '',
  );
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON; the status decides.
  }
  const body = { text, json };
  return mapError?.(response, body) ?? defaultError(response, body);
}

function urlOf(url: string | URL, query: HttpRequest['query']): string | URL {
  if (!query) return url;
  const built = new URL(url);
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const one of value) built.searchParams.append(name, one);
    else built.searchParams.set(name, String(value));
  }
  return built;
}

/**
 * A client for a provider's API within these limits, adding the account's
 * token to each call. The core makes one for each run; a connector's own
 * tests get one from `testContext` (`@embassys/connector-sdk/testing`).
 */
export function connectorHttp(options: HttpOptions): HttpClient {
  const { fetch, mapError } = options;

  async function init(request: HttpRequest, accept: string | null): Promise<RequestInit> {
    const headers: Record<string, string> = {};
    const token = options.token ? await options.token() : null;
    const placement = options.placement;
    if (token && !placement) headers.authorization = `Bearer ${token}`;
    else if (token && placement?.in === 'header')
      headers[placement.name.toLowerCase()] = placement.format(token);
    if (accept) headers.accept = accept;
    let body: string | Uint8Array<ArrayBuffer> | undefined = request.body;
    if (request.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(request.json);
    } else if (request.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(request.form).toString();
    }
    // An API key's header is never replaced by the request's own.
    const keyHeader = placement?.in === 'header' && token ? placement.name.toLowerCase() : null;
    for (const [name, value] of Object.entries(request.headers ?? {}))
      if (name.toLowerCase() !== keyHeader) headers[name] = value;
    const signal = request.signal === undefined ? (options.signal ?? null) : request.signal;
    return {
      method: request.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    };
  }

  /** One attempt: the body's bytes, null for a gone item when `gone`, or a ConnectorError. */
  async function attempt(
    url: string | URL,
    base: RequestInit,
    maxBytes: number,
    timeoutMs: number,
    gone: boolean,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = base.signal ? AbortSignal.any([base.signal, timeout]) : timeout;
    // The caller's own abort is passed on as it is; anything else is the provider's.
    const unavailable = (error: unknown) => {
      if (base.signal?.aborted) return error;
      // A fetch that already knows what failed, such as the deployment's
      // connectorFetch (D68) or a credential broker, is believed.
      if (error instanceof ConnectorError) return error;
      return new ConnectorError(
        'temporarily_unavailable',
        timeout.aborted ? `no answer in ${timeoutMs} ms` : String(error),
      );
    };
    let response: Response;
    try {
      response = await fetch(url, { ...base, signal, redirect: 'manual' });
    } catch (error) {
      throw unavailable(error);
    }
    if (gone && (response.status === 404 || response.status === 410)) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    try {
      if (!response.ok) throw await failure(response, mapError);
      return await read(response, maxBytes);
    } catch (error) {
      throw error instanceof ConnectorError ? error : unavailable(error);
    }
  }

  /** A read (GET) is tried once more when the provider fails, times out or cannot be reached. */
  async function send(
    url: string | URL,
    request: HttpRequest,
    accept: string | null,
    gone: boolean,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    const base = await init(request, accept);
    const placement = options.placement;
    const token = placement?.in === 'query' && options.token ? await options.token() : null;
    // A key in the query goes last, over any parameter of the same name.
    const target = urlOf(
      url,
      token ? { ...request.query, [placement!.name]: placement!.format(token) } : request.query,
    );
    const safe = (base.method ?? 'GET').toUpperCase() === 'GET';
    const maxBytes = request.maxBytes ?? MAX_RESPONSE_BYTES;
    const timeoutMs = request.timeoutMs ?? TIMEOUT_MS;
    try {
      return await attempt(target, base, maxBytes, timeoutMs, gone);
    } catch (error) {
      if (!safe || !(error instanceof ConnectorError) || error.reason !== 'temporarily_unavailable')
        throw error;
      return attempt(target, base, maxBytes, timeoutMs, gone);
    }
  }

  const client: HttpClient = {
    async json(url: string | URL, request: JsonRequest = {}): Promise<any> {
      const bytes = await send(url, request, 'application/json', request.gone === 'null');
      if (bytes === null) return null;
      const text = new TextDecoder().decode(bytes);
      let value: unknown = {};
      if (text) {
        try {
          value = JSON.parse(text) as unknown;
        } catch {
          throw new ConnectorError('invalid_response', 'not JSON');
        }
      }
      if (!request.schema) return value;
      const parsed = request.schema.safeParse(value);
      if (!parsed.success) throw new ConnectorError('invalid_response', request.what ?? 'answer');
      return parsed.data;
    },
    async bytes(url, request = {}) {
      return (await send(url, request, null, false))!;
    },
    withBearer(token) {
      return connectorHttp({ ...options, token: async () => token });
    },
    withKey(key, placement) {
      return connectorHttp({ ...options, token: async () => key, placement });
    },
  };
  return client;
}

/**
 * The pieces every `/v1` route shares, in the client API's shapes so the
 * Embassys apps can use this server (docs/compatibility.md): the error
 * envelope, the trace id, and keyset paging. The contract is
 * `contracts/openapi.json`.
 */
import { b64url, fromB64url } from '@embassys/core';
import { parseId, type Id, type IdKind } from '@embassys/storage';
import type { Context, MiddlewareHandler } from 'hono';

declare module 'hono' {
  interface ContextVariableMap {
    traceId: string;
  }
}

export type ApiStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 503;

/** The client API's coarse `error` code for each status; `reason` carries the cause. */
const ERRORS: Record<ApiStatus, string> = {
  400: 'bad_request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  410: 'gone',
  413: 'payload_too_large',
  422: 'unprocessable',
  429: 'rate_limited',
  500: 'internal_error',
  503: 'unavailable',
};

/** A failure to answer in the envelope; route code throws it or calls `apiError`. */
export class ApiError extends Error {
  readonly status: ApiStatus;
  readonly reason: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: ApiStatus,
    reason: string,
    message: string = reason,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

/**
 * An ID the request gives (in its path, query or body) as the kind it must
 * be (D115), or the route's own refusal for one that names nothing: an ID
 * that cannot be one names nothing too.
 */
export function idOr<K extends IdKind>(
  kind: K | readonly K[],
  raw: unknown,
  status: ApiStatus,
  reason: string,
  message?: string,
): Id<K> {
  const id = parseId(kind, raw);
  if (!id) throw new ApiError(status, reason, message);
  return id;
}

const TRACE_ID = /^[A-Za-z0-9._-]{1,64}$/;

function newTraceId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

/** The request's trace id, also when the trace middleware did not run. */
export function traceId(c: Context): string {
  let id = c.get('traceId');
  if (!id) {
    id = newTraceId();
    c.set('traceId', id);
  }
  return id;
}

/**
 * One id per request, echoed in `X-Trace-Id`, taken from the caller's own
 * `X-Trace-Id` when it sent a sensible one. API answers are never cached
 * unless the route says so, and send no referrer.
 */
export function trace(): MiddlewareHandler {
  return async (c, next) => {
    const sent = c.req.header('x-trace-id');
    c.set('traceId', sent && TRACE_ID.test(sent) ? sent : newTraceId());
    await next();
    const headers: Record<string, string> = { 'x-trace-id': c.get('traceId') };
    const path = c.req.path;
    if (path.startsWith('/v1/') || path.startsWith('/auth/')) {
      if (!c.res.headers.has('cache-control')) headers['cache-control'] = 'no-store';
      headers['referrer-policy'] = 'no-referrer';
    }
    try {
      for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
    } catch {
      // A response with immutable headers (`Response.redirect`, a proxied fetch): copy it.
      const copy = new Response(c.res.body, c.res);
      for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
      c.res = undefined;
      c.res = copy;
    }
  };
}

/** The envelope: `{error, reason, message, trace_id}`, plus `details` when there are any. */
export function apiError(
  c: Context,
  status: ApiStatus,
  reason: string,
  message: string = reason,
  details?: Record<string, unknown>,
): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (status === 401) headers['www-authenticate'] = 'Bearer error="invalid_token"';
  return c.json(
    {
      error: ERRORS[status],
      reason,
      message,
      ...(details ? { details } : {}),
      trace_id: traceId(c),
    },
    status,
    headers,
  );
}

const RATE_LIMITED =
  'Too many requests. Slow down and retry after the interval given in the Retry-After header.';

/**
 * A call the deployment's limiter refused (D61): 429 in the error envelope
 * with reason `rate_limited`, `details.retry_after` and a `Retry-After`
 * header, as every refusal of `shouldThrottle` at the edge answers. For a
 * deployment's own routes (`hooks.routes`) that refuse the same way.
 */
export function rateLimitedResponse(seconds: number, trace: string = newTraceId()): Response {
  const wait = Math.max(1, Math.ceil(seconds));
  return Response.json(
    {
      error: ERRORS[429],
      reason: 'rate_limited',
      message: RATE_LIMITED,
      details: { retry_after: wait },
      trace_id: trace,
    },
    {
      status: 429,
      headers: { 'cache-control': 'no-store', 'retry-after': String(wait), 'x-trace-id': trace },
    },
  );
}

/** Answers a thrown `ApiError`; anything else is the caller's to handle. */
export function errorResponse(c: Context, error: ApiError): Response {
  return apiError(c, error.status, error.reason, error.message, error.details);
}

/** The client API's answer when nobody is signed in: 401 `no_credentials`. */
export function unauthenticated(c: Context): Response {
  return apiError(c, 401, 'no_credentials', 'Authentication failed');
}

/**
 * A UUID that always comes out the same for the same parts, for things
 * the client API names by UUID that Embassy keys otherwise (an assistant's
 * consent, for one). Formatted as a version 8 UUID.
 */
export async function stableUuid(...parts: string[]): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts))),
  ).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Paging. Lists keep bare JSON arrays; the next page and the total travel in
// headers, so a client that ignores them keeps working.

const NEXT_CURSOR = 'x-next-cursor';
const TOTAL_COUNT = 'x-total-count';
const MAX_CURSOR_LENGTH = 2048;

/** A sort-key value: strings, integers, null, or a time. */
export type CursorValue = string | number | null | Date;

async function scopeOf(filters: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(filters).sort(([a], [b]) => (a < b ? -1 : 1))),
  );
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)),
  );
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A cursor that continues after `after` under exactly these filters. It is
 * opaque but not secret: the rows behind it are always the caller's own.
 */
export async function encodeCursor(
  after: CursorValue[],
  filters: Record<string, unknown>,
): Promise<string> {
  const values = after.map((value) => (value instanceof Date ? { t: value.toISOString() } : value));
  return b64url(new TextEncoder().encode(JSON.stringify({ a: values, f: await scopeOf(filters) })));
}

/**
 * The sort key a cursor continues after, or null for the first page. A cursor
 * issued for other filters is refused (`cursor_mismatch`), never restarted.
 */
export async function decodeCursor(
  token: string | undefined,
  filters: Record<string, unknown>,
  size: number,
): Promise<CursorValue[] | null> {
  if (!token) return null;
  let after: CursorValue[];
  let scope: unknown;
  try {
    if (token.length > MAX_CURSOR_LENGTH) throw new Error('too long');
    const value = JSON.parse(new TextDecoder().decode(fromB64url(token))) as {
      a?: unknown;
      f?: unknown;
    };
    if (!Array.isArray(value.a) || value.a.length !== size) throw new Error('wrong shape');
    after = value.a.map((item: unknown) => {
      if (item === null || typeof item === 'string' || Number.isInteger(item))
        return item as CursorValue;
      if (
        typeof item === 'object' &&
        Object.keys(item).length === 1 &&
        typeof (item as { t?: unknown }).t === 'string'
      ) {
        const at = new Date((item as { t: string }).t);
        if (Number.isNaN(at.getTime())) throw new Error('bad time');
        return at;
      }
      throw new Error('unexpected value');
    });
    scope = value.f;
  } catch {
    throw new ApiError(400, 'cursor_invalid', 'this cursor is malformed; start the list again');
  }
  if (scope !== (await scopeOf(filters)))
    throw new ApiError(
      400,
      'cursor_mismatch',
      'this cursor was issued for different filters; start the list again',
    );
  return after;
}

/** `limit` from the query: a whole number from 1 to `max`, else `fallback`. */
export function pageLimit(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > max)
    throw new ApiError(422, 'schema_validation_failed', `limit must be 1 to ${max}`);
  return limit;
}

/** The paging headers for one page. */
export function pageHeaders(next: string | null, total?: number): Record<string, string> {
  const headers: Record<string, string> = {};
  if (next) headers[NEXT_CURSOR] = next;
  if (total !== undefined) headers[TOTAL_COUNT] = String(total);
  return headers;
}

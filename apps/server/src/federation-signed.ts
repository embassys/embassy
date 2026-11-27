/**
 * Calls another server or central signed (D95): one middleware that checks
 * the signature before a route sees the call. It refuses a server that has
 * not joined the federation, reads the body only up to `maxBytes` (it stops
 * reading past that), verifies the signature over the body, and sets the
 * principal to the signing server (`peer`). The route reads the checked body
 * as `c.get('signedBody')`.
 *
 * Refusals keep each protocol's shape: central's portal reads the client
 * API's error envelope; another server reads the federation's `{error: reason}`
 * (`FederationError`), so any server speaking the protocol can ask this one
 * (docs/compatibility.md).
 */
import { SignatureError, type Federation } from '@embassys/central';
import type { Context, MiddlewareHandler } from 'hono';
import { ApiError } from './api.ts';
import type { Env } from './principal.ts';

/** A refusal in the federation protocol's own shape: `{error: reason}`. */
export class FederationError extends Error {
  readonly status: 400 | 401 | 403 | 404;
  readonly reason: string;

  constructor(status: 400 | 401 | 403 | 404, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

/** The federation's answer to a refusal. */
export function federationErrorResponse(c: Context, error: FederationError): Response {
  return c.json({ error: error.reason }, error.status, { 'cache-control': 'no-store' });
}

/** The body, read up to `maxBytes`; null when it is longer, and reading stops there. */
export async function cappedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return body;
}

/**
 * Checks a call signed by `central` (its tenant portal, `verifyCentral`) or by
 * a `peer` server (`verify`) before the route runs.
 */
export function federationSigned(
  federation: Federation | null,
  { from, maxBytes }: { from: 'central' | 'peer'; maxBytes: number },
): MiddlewareHandler<Env> {
  const refuse = (status: 401 | 404, reason: string, message?: string) =>
    from === 'central'
      ? new ApiError(status, reason, message ?? reason)
      : new FederationError(status, reason);
  return async (c, next) => {
    if (!federation) throw refuse(404, 'not_federated', 'This server is not federated.');
    const body = await cappedBytes(c.req.raw, maxBytes);
    if (!body) throw refuse(401, 'body_too_large');
    let tenant: string;
    try {
      const signed =
        from === 'central'
          ? await federation.inbound.verifyCentral(c.req.raw, body)
          : await federation.inbound.verify(c.req.raw, body);
      tenant = signed.tenant;
    } catch (failure) {
      if (failure instanceof SignatureError) throw refuse(401, failure.reason);
      throw failure;
    }
    c.set('principal', { kind: 'peer', userId: null, role: null, tenant });
    c.set('signedBody', body);
    await next();
  };
}

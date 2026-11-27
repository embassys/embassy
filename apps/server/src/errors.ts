/**
 * One error path for every route (D95): a route throws, and the server's one
 * `onError` answers. An `ApiError` is answered as it says; a refusal from the
 * core (`AccessError`) by the table below, or by the table the route chose
 * with `refusals(…)`, where the client API answers some reasons its own way;
 * anything else is logged with the trace id and answered 500, with nothing
 * about it in the body. What a request sends is checked only by the readers
 * below (`parseBody`, `parseQuery`, `parseValue`, `parseForm`), which answer
 * 422 or 400, so a `ZodError` reaching `onError` is never the caller's: it is
 * stored or internal data that failed its schema (`internal.invalid_data`). The federation protocol keeps its own shape
 * (`FederationError`, `{error: reason}`).
 */
import { AccessError } from '@embassys/core';
import { idSchema, type Id, type IdKind } from '@embassys/storage';
import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import * as z from 'zod';
import { ApiError, apiError, errorResponse, traceId, type ApiStatus } from './api.ts';
import { FederationError, federationErrorResponse } from './federation-signed.ts';
import type { Log } from './log.ts';
import type { Observe } from './observe.ts';
import type { Env } from './principal.ts';

/** How one refusal is answered: its status, and the reason and message when not the core's. */
export interface Refusal {
  status: ApiStatus;
  reason?: string;
  message?: string;
}

/** How a route answers the core's refusals; null passes one on as unexpected (500). */
export type Refusals = (error: AccessError) => Refusal | null;

/** A refusal of a service the admin turned off, answered with 503. */
export function isOff(reason: string): boolean {
  return reason.startsWith('integration_disabled:');
}

const NOT_FOUND = new Set(['not_found', 'grant_not_found', 'connector_not_found']);

/** Refusals of an approval's choices, answered with 422. */
const UNPROCESSABLE = new Set([
  'account_choice_required',
  'owner_binding_required',
  'calendar_invalid',
  'account_bindings_invalid',
  'immediate_action_not_approved',
  'immediate_action_one_account',
  'exact_inputs_required',
  'guardrail_choice_required',
  'review_not_available',
  'attachment_downloads_require_email_attachments',
  'expires_at_invalid',
  'one_location_device',
]);

/**
 * The table: a refusal from the core on a request or a permission, as the
 * client API answers it (404 for what is not the caller's, 422 for an
 * owner's choice that cannot be, 503 for a service turned off, else 409).
 */
export const REFUSALS: Refusals = (error) => ({
  status: NOT_FOUND.has(error.reason)
    ? 404
    : UNPROCESSABLE.has(error.reason)
      ? 422
      : isOff(error.reason)
        ? 503
        : 409,
});

/** Answers this route's refusals from the core with `table` rather than `REFUSALS`. */
export function refusals(table: Refusals): MiddlewareHandler<Env> {
  return async (c, next) => {
    c.set('refusals', table);
    await next();
  };
}

/** The answer to a refusal from the core, by the route's table; null when it is unexpected. */
function refusalResponse(c: Context<Env>, error: AccessError): Response | null {
  const refusal = (c.get('refusals') ?? REFUSALS)(error);
  if (!refusal) return null;
  const response = apiError(
    c,
    refusal.status,
    refusal.reason ?? error.reason,
    refusal.message ?? error.detail ?? error.reason,
  );
  if (refusal.status === 429 && error.retryAfter)
    response.headers.set('retry-after', String(error.retryAfter));
  return response;
}

/** The route pattern a request matched, such as `/v1/grants/:id`, for what is observed (D78). */
function routeOf(c: Context): string {
  return matchedRoutes(c).findLast((r) => r.method !== 'ALL')?.path ?? 'unmatched';
}

/** Deliberately opaque: the detail goes to the log with the trace id. */
function internalError(c: Context): Response {
  return apiError(c, 500, 'internal_error', 'something went wrong handling this request');
}

/** The server's `onError`: every failure a route throws, answered in the client API's envelope. */
export function onError(log: Log, observe: Observe) {
  return (error: Error, c: Context<Env>): Response => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof ApiError) return errorResponse(c, error);
    if (error instanceof FederationError) return federationErrorResponse(c, error);
    if (error instanceof AccessError) {
      const answered = refusalResponse(c, error);
      if (answered) return answered;
    }
    if (error instanceof z.core.$ZodError) return invalidData(log, observe, c, error);
    if (isNulRefused(error))
      return apiError(c, 400, 'invalid_request', 'the request contains a NUL character');
    return unexpected(log, observe, c, error);
  };
}

/**
 * Stored or internal data that failed its schema: logged with where and why,
 * never the values, and answered as any unexpected failure.
 */
function invalidData(log: Log, observe: Observe, c: Context, error: z.core.$ZodError): Response {
  log.error('internal.invalid_data', {
    trace_id: traceId(c),
    route: routeOf(c),
    issues: error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      code: issue.code,
    })),
  });
  observe({ kind: 'request_failed', method: c.req.method, route: routeOf(c) });
  return internalError(c);
}

/**
 * Postgres refusing a NUL character in text (`22021`), from a value a route
 * read without `parseValue`: the caller's input, answered 400 rather than as
 * the server's failure.
 */
function isNulRefused(error: unknown): boolean {
  for (let at = error, depth = 0; at && depth < 4; depth++) {
    if ((at as { code?: unknown }).code === '22021') return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/** An unexpected failure: logged with the trace id, observed, and answered 500. */
export function unexpected(log: Log, observe: Observe, c: Context, error: unknown): Response {
  log.error('request.unhandled', { trace_id: traceId(c), error });
  observe({ kind: 'request_failed', method: c.req.method, route: routeOf(c) });
  return internalError(c);
}

// Reading what a request sends. Each throws the answer to a body or query that
// fails its schema, so a route reads only valid input.

/** The answer to a body or query that fails its schema: 422 `schema_validation_failed`. */
function schemaError(error: z.ZodError): ApiError {
  return new ApiError(
    422,
    'schema_validation_failed',
    'the request body or query string is not valid',
    {
      errors: error.issues.map((issue) => ({
        field: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    },
  );
}

/**
 * The JSON body, checked against `schema`. A body that is not JSON reads as
 * `empty` (undefined unless the route takes a missing body as `{}`).
 */
export async function parseBody<T extends z.ZodType>(
  c: Context,
  schema: T,
  empty?: unknown,
): Promise<z.infer<T>> {
  const body: unknown = await c.req.json().catch(() => empty);
  return parseValue(schema, body);
}

/** The query string, checked against `schema`. */
export function parseQuery<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  return parseValue(schema, c.req.query());
}

/**
 * An ID the request gives, checked as a UUID (a 422 otherwise, as the client
 * API answers) and typed as the kind it must be (D115).
 */
export function uuidOf<K extends IdKind>(kind: K): z.ZodType<Id<K>, string> {
  return z.uuid().pipe(idSchema(kind));
}

/**
 * Where `value` holds a NUL character, as a field path ('' for the value
 * itself), or null. No storage keeps one in text: Postgres refuses it.
 */
function nulAt(value: unknown, path: string[] = []): string | null {
  if (typeof value === 'string') return value.includes('\0') ? path.join('.') : null;
  if (!value || typeof value !== 'object') return null;
  for (const [key, item] of Object.entries(value)) {
    const at = key.includes('\0') ? [...path, key].join('.') : nulAt(item, [...path, key]);
    if (at !== null) return at;
  }
  return null;
}

/** One value from the request, such as a path parameter, checked against `schema`. */
export function parseValue<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const nul = nulAt(value);
  if (nul !== null)
    throw new ApiError(
      422,
      'schema_validation_failed',
      'the request body or query string is not valid',
      { errors: [{ field: nul, message: 'must not contain a NUL character' }] },
    );
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw schemaError(parsed.error);
  return parsed.data;
}

// The pages' refusals: the setup, recovery and invite pages, and the admin's.

/** The reason a page's refusal gives when it names none. */
const PAGE_REASONS = {
  400: 'invalid_request',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  410: 'gone',
  429: 'rate_limited',
} as const;

/** A refusal the app's pages show: its `message` is for the person. */
export function pageError(
  status: keyof typeof PAGE_REASONS,
  message: string,
  reason: string = PAGE_REASONS[status],
): ApiError {
  return new ApiError(status, reason, message);
}

/** The first problem with a form, in the person's words. */
export function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Check the form and try again.';
}

/** A page's form, checked against `schema`; a problem is a 400 with the first issue's message. */
export async function parseForm<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const body: unknown = await c.req.json().catch(() => null);
  if (nulAt(body) !== null) throw pageError(400, 'Remove the NUL character and try again.');
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw pageError(400, firstIssue(parsed.error));
  return parsed.data;
}

/**
 * A refusal on an admin page, with the message it shows and the setup
 * guide's step to redo (`details.redo`).
 */
export function adminError(status: 400 | 404 | 409, message: string, redo?: string): ApiError {
  return new ApiError(
    status,
    status === 400 ? 'refused' : status === 404 ? 'not_found' : 'conflict',
    message,
    redo ? { redo } : undefined,
  );
}

/** A text field of an admin form: trimmed, and empty when it is missing or not text. */
const text = z.unknown().transform((value) => (typeof value === 'string' ? value.trim() : ''));

/** An admin form's text fields, by name; anything else reads as empty. */
export async function adminForm<K extends string>(
  c: Context,
  ...names: K[]
): Promise<Record<K, string>> {
  const body: unknown = await c.req.json().catch(() => ({}));
  if (nulAt(body) !== null) throw adminError(400, 'Remove the NUL character and try again.');
  const data = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  return Object.fromEntries(names.map((name) => [name, text.parse(data[name])])) as Record<
    K,
    string
  >;
}

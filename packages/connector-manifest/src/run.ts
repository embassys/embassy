/**
 * Runs one compiled tool: its guard, its one call through the run's
 * `http` client (the account's token, the limits of one provider call, and
 * only the pinned document's server), then for a read its records mapped,
 * checked against their shape and released one by one.
 *
 * The limits a permission set reach the run in `context.bindings.limits`.
 * Without them the call is the owner's own, which every limit allows, so the
 * guard and release checks are not run.
 */
import { ConnectorError, type HttpClient, type RunContext } from '@embassys/connector-sdk';
import { ExpressionError } from './cel.ts';
import type { CompiledTool, CompiledWith } from './compile.ts';
import type { Operation } from './openapi.ts';

/** The most records one read returns. */
export const MAX_RECORDS = 500;

/** The code a call outside its approval is refused with. */
export const OUTSIDE_LIMITS = 'custom.outside_limits';

type Values = Record<string, unknown>;

/** The limits a permission set for this run, or null for the owner's own call. */
function limitsOf(context: RunContext<unknown>): Values | null {
  const limits = context.bindings?.limits;
  return limits && typeof limits === 'object' && !Array.isArray(limits) ? (limits as Values) : null;
}

/** The input with every declared input present, null where it was left out. */
function withNulls(compiled: CompiledTool, input: Values): Values {
  const out: Values = {};
  for (const name of Object.keys(compiled.tool.input)) out[name] = input[name] ?? null;
  return out;
}

function evaluate(value: CompiledWith, names: Values): unknown {
  if ('literal' in value) return value.literal;
  if ('expression' in value) return value.expression(names);
  const out: Values = {};
  for (const [key, inner] of Object.entries(value.object)) {
    const result = evaluate(inner, names);
    if (result !== null && result !== undefined) out[key] = result;
  }
  return out;
}

/**
 * What a write would send for these inputs, as one line of JSON: each `with`
 * value evaluated, the inputs left out dropped. The owner sees it beside the
 * developer's own preview, so the preview cannot say one thing and send another.
 */
export function sentValues(compiled: CompiledTool, given: Values): string {
  const input = withNulls(compiled, given);
  const out: Values = {};
  for (const [key, value] of Object.entries(compiled.with)) {
    try {
      const result = evaluate(value, { input, limits: {} });
      if (result !== null && result !== undefined) out[key] = result;
    } catch {
      out[key] = '(not known before it runs)';
    }
  }
  return JSON.stringify(out);
}

/** A parameter's value as it goes into a URL or a header. */
function scalar(name: string, value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  throw new ConnectorError('invalid_input', `${name} is not text, a number or true or false`);
}

/** The request the tool's `with` makes of its operation. */
function requestOf(operation: Operation, withValues: Record<string, CompiledWith>, names: Values) {
  const values: Values = {};
  for (const [key, value] of Object.entries(withValues)) {
    try {
      values[key] = evaluate(value, names);
    } catch (error) {
      if (error instanceof ExpressionError)
        throw new ConnectorError('invalid_input', `with.${key}: ${error.message}`);
      throw error;
    }
  }
  let path = operation.path;
  const query: Record<string, string | readonly string[]> = {};
  // The API's own headers first; a tool cannot set one of them (`compileConnector`).
  const headers: Record<string, string> = { ...operation.headers };
  const sent = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  for (const parameter of operation.parameters) {
    if (parameter.in === 'header' && sent.has(parameter.name.toLowerCase())) continue;
    const value = values[parameter.name];
    if (value === null || value === undefined) {
      if (parameter.required)
        throw new ConnectorError('invalid_input', `${parameter.name} is required`);
      continue;
    }
    if (parameter.in === 'path') {
      const segment = scalar(parameter.name, value);
      // Encoding leaves `.` and `..`, which the URL would resolve to another path.
      if (segment === '' || segment === '.' || segment === '..')
        throw new ConnectorError('invalid_input', `${parameter.name} is not a path segment`);
      path = path.replaceAll(`{${parameter.name}}`, encodeURIComponent(segment));
    } else if (parameter.in === 'query')
      query[parameter.name] = Array.isArray(value)
        ? value.map((one) => scalar(parameter.name, one))
        : scalar(parameter.name, value);
    else if (parameter.in === 'header') headers[parameter.name] = scalar(parameter.name, value);
  }
  const url = new URL(`${operation.server}${path}`);
  // The path's values are encoded, so the address stays on the document's server.
  if (url.origin !== new URL(operation.server).origin)
    throw new ConnectorError('invalid_input', 'the address left the API’s server');
  const body = values.body;
  return { url, query, headers, ...(body !== undefined && body !== null ? { json: body } : {}) };
}

/**
 * Calls one operation with `with` evaluated over `names`, through `http`
 * (which carries the account's credential): a tool's call, a picker's or the
 * one that names an account.
 */
export async function callOperation(
  http: HttpClient,
  operation: Operation,
  withValues: Record<string, CompiledWith>,
  names: Values,
  what: string,
): Promise<unknown> {
  const request = requestOf(operation, withValues, names);
  return http.json(request.url, {
    method: operation.method,
    query: request.query,
    headers: request.headers,
    ...('json' in request ? { json: request.json } : {}),
    what,
  });
}

/** Whether every check holds for these names; a check that fails to run does not hold. */
function holds(checks: readonly ((names: Values) => unknown)[], names: Values): boolean {
  return checks.every((check) => {
    try {
      return check(names) === true;
    } catch {
      return false;
    }
  });
}

/** One mapped field: a field the provider left out reads as null. */
function field(run: (names: Values) => unknown, names: Values): unknown {
  try {
    return run(names) ?? null;
  } catch (error) {
    if (error instanceof ExpressionError && error.message.startsWith('No such key')) return null;
    throw error;
  }
}

function mapRecord(compiled: CompiledTool, names: Values): Values {
  const raw: Values = {};
  for (const [name, run] of Object.entries(compiled.map)) {
    try {
      raw[name] = field(run, names);
    } catch (error) {
      throw new ConnectorError(
        'invalid_response',
        `${compiled.tool.name}: ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const parsed = compiled.record.safeParse(raw);
  if (!parsed.success)
    throw new ConnectorError(
      'invalid_response',
      `${compiled.tool.name}: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`,
    );
  return parsed.data as Values;
}

export async function runTool(
  compiled: CompiledTool,
  context: RunContext<unknown>,
  given: Values,
): Promise<Values> {
  const { tool } = compiled;
  const input = withNulls(compiled, given);
  const limits = limitsOf(context);
  if (limits && !holds(compiled.guard, { input, limits }))
    throw new ConnectorError('refused', {
      code: OUTSIDE_LIMITS,
      message: 'This call asks for more than the permission allows.',
    });

  const response = await callOperation(
    context.http,
    compiled.operation,
    compiled.with,
    {
      input,
      limits: limits ?? {},
    },
    tool.name,
  );

  if (tool.effect === 'write') return mapRecord(compiled, { item: response, response, input });

  let items: unknown;
  try {
    items = compiled.items!({ response, input });
  } catch (error) {
    throw new ConnectorError(
      'invalid_response',
      `${tool.name}: items: ${(error as Error).message}`,
    );
  }
  if (!Array.isArray(items))
    throw new ConnectorError('invalid_response', `${tool.name}: items is not a list`);
  const mapped = items
    .slice(0, MAX_RECORDS)
    .map((item) => mapRecord(compiled, { item, response, input }));

  let records = mapped;
  if (limits) {
    records = mapped.filter((record) => holds(compiled.release, { record, input, limits }));
    const redact = compiled.redact;
    if (redact) {
      let allowed: unknown;
      try {
        allowed = redact.allowed({ record: {}, input, limits });
      } catch {
        allowed = [];
      }
      const shared = new Set(Array.isArray(allowed) ? allowed.map(String) : []);
      records = records.map((record) => {
        const out = { ...record };
        for (const name of redact.fields) if (!shared.has(name) && name in out) out[name] = null;
        return out;
      });
    }
  }
  const out: Values = { records, withheld: mapped.length - records.length };
  if (compiled.page) {
    let next: unknown = null;
    try {
      next = compiled.page.next({ response, input });
    } catch {
      next = null;
    }
    out.cursor = typeof next === 'string' && next !== '' ? next : null;
  }
  return out;
}

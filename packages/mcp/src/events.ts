/**
 * MCP events, the `ai.embassys/events` extension (docs/compatibility.md):
 * `events/list`, `events/subscribe` and `events/unsubscribe`, on protocol
 * 2026-07-28 only, advertised on `server/discover` as `capabilities.events`
 * and as the specification's `io.modelcontextprotocol/events` (D266).
 * What a subscription watches and how it is delivered is the server's
 * (`McpEvents`); this registers the methods and turns its refusals into
 * JSON-RPC errors, with the specification's codes for a client that
 * declares its extension.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  type ServerContext,
} from '@modelcontextprotocol/server';
import * as z from 'zod';
import { EVENTS_EXTENSION, STANDARD_EVENTS_EXTENSION } from './protocol-ids.ts';
import type { McpCaller } from './tools/tool.ts';

/** The first protocol that has the methods. */
const EVENTS_VERSION = '2026-07-28';

/** A refusal with the extension's code and safe data, such as `-32012` "Event access unavailable". */
export class McpEventError extends Error {
  readonly code: number;
  readonly data: Record<string, unknown> | undefined;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// An event that takes no filter (`question.asked`) may be subscribed to without `arguments`.
export const subscribeParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  delivery: z.record(z.string(), z.unknown()),
  cursor: z.string().nullish(),
  ttlMs: z.number().int().positive().nullish(),
});
export type SubscribeParams = z.infer<typeof subscribeParams>;

export const unsubscribeParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  delivery: z.record(z.string(), z.unknown()),
});
export type UnsubscribeParams = z.infer<typeof unsubscribeParams>;

/** What the server does for each method, for one caller. */
export interface McpEventsPort {
  list(caller: McpCaller, cursor: unknown): Promise<Record<string, unknown>>;
  subscribe(caller: McpCaller, params: SubscribeParams): Promise<Record<string, unknown>>;
  unsubscribe(caller: McpCaller, params: UnsubscribeParams): Promise<Record<string, unknown>>;
}

function modern(ctx: ServerContext): boolean {
  const version = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
    PROTOCOL_VERSION_META_KEY
  ];
  return typeof version === 'string' && version >= EVENTS_VERSION;
}

/** Whether the request's client capabilities declare the specification's extension. */
function standard(ctx: ServerContext): boolean {
  const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
    CLIENT_CAPABILITIES_META_KEY
  ] as { extensions?: unknown } | undefined;
  const extensions = capabilities?.extensions;
  return (
    typeof extensions === 'object' &&
    extensions !== null &&
    Object.hasOwn(extensions, STANDARD_EVENTS_EXTENSION)
  );
}

/**
 * A callback's failure as one of the specification's categories: an endpoint
 * that answered but did not echo the challenge is `challenge_failed`, one that
 * could not be reached `connection_refused` or `timeout`.
 */
const CALLBACK_REASONS: Record<string, string> = {
  challenge_failed: 'challenge_failed',
  response_too_large: 'challenge_failed',
  timeout: 'timeout',
  connection_failed: 'connection_refused',
  dns_failed: 'connection_refused',
  blocked_address: 'connection_refused',
};

/**
 * A refusal in the specification's codes (its Error Handling): `-32012`
 * becomes Forbidden, `-32013` ResourceExhausted, `-32014` Unsupported for a
 * delivery mode and NotFound for an event, `-32015` CallbackEndpointError.
 * Other codes are the same in both.
 */
function standardError(error: McpEventError): ProtocolError {
  const data = error.data;
  switch (error.code) {
    case -32012:
      return new ProtocolError(-32024, error.message, data);
    case -32013:
      return new ProtocolError(-32025, error.message, data);
    case -32014:
      return new ProtocolError(data?.feature ? -32026 : -32023, error.message, data);
    case -32015:
      return new ProtocolError(-32027, error.message, {
        reason: CALLBACK_REASONS[String(data?.reason)] ?? 'challenge_failed',
      });
    default:
      return new ProtocolError(error.code, error.message, data);
  }
}

/** An event method, as the limiter is asked about it. */
export type EventMethod = 'events/list' | 'events/subscribe' | 'events/unsubscribe';

/** The JSON-RPC code of a method call the limiter held back, with `retry_after` in its data. */
export const RATE_LIMITED_CODE = -32029;

/**
 * Registers the methods on a server acting for `caller`; `limit` answers how
 * long a call must wait (the limiter's `mcp.events`), or null to go on.
 */
export function registerEvents(
  server: McpServer,
  caller: McpCaller,
  events: McpEventsPort,
  limit: (method: EventMethod) => Promise<number | null> = async () => null,
): void {
  // The top-level `events` is what clients built on the draft read; the specification's key is the extension's own.
  server.server.registerCapabilities({
    events: {},
    extensions: { [EVENTS_EXTENSION]: {}, [STANDARD_EVENTS_EXTENSION]: {} },
  } as Parameters<typeof server.server.registerCapabilities>[0]);
  const method =
    <P>(name: EventMethod, run: (params: P) => Promise<Record<string, unknown>>) =>
    async (params: P, ctx: ServerContext) => {
      // Earlier protocols get method-not-found, as if the methods did not exist.
      if (!modern(ctx)) throw new ProtocolError(-32601, 'Method not found');
      const retryAfter = await limit(name);
      if (retryAfter !== null)
        throw new ProtocolError(RATE_LIMITED_CODE, 'Rate limited', {
          reason: 'rate_limited',
          retry_after: retryAfter,
        });
      try {
        return await run(params);
      } catch (error) {
        if (error instanceof McpEventError)
          throw standard(ctx)
            ? standardError(error)
            : new ProtocolError(error.code, error.message, error.data);
        throw error;
      }
    };
  server.server.setRequestHandler(
    'events/list',
    { params: z.looseObject({ cursor: z.unknown().optional() }) },
    method('events/list', (params) => events.list(caller, params.cursor)),
  );
  server.server.setRequestHandler(
    'events/subscribe',
    { params: subscribeParams },
    method('events/subscribe', (params) => events.subscribe(caller, params)),
  );
  server.server.setRequestHandler(
    'events/unsubscribe',
    { params: unsubscribeParams },
    method('events/unsubscribe', (params) => events.unsubscribe(caller, params)),
  );
}

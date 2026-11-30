/**
 * MCP events, the `ai.embassys/events` extension (docs/compatibility.md):
 * `events/list`, `events/subscribe` and `events/unsubscribe`, on protocol
 * 2026-07-28 only, advertised as `capabilities.events` on `server/discover`.
 * What a subscription watches and how it is delivered is the server's
 * (`McpEvents`); this registers the methods and turns its refusals into
 * JSON-RPC errors.
 */
import {
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  type ServerContext,
} from '@modelcontextprotocol/server';
import * as z from 'zod';
import { EVENTS_EXTENSION } from './protocol-ids.ts';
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
  server.server.registerCapabilities({
    events: {},
    extensions: { [EVENTS_EXTENSION]: {} },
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
          throw new ProtocolError(error.code, error.message, error.data);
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

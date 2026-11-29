/**
 * A tool of the MCP server: its name, its MCP definition, whether this server
 * offers it, and what a call does. `EmbassyMcp.server()` registers every
 * capability tool and helper whose `enabled` says so, and wraps each call in
 * the limiter and the refusal every tool answers alike.
 */
import type { Id } from '@embassys/storage';
import type { ConnectorRegistry } from '@embassys/connector-sdk';
import type { AppLinks, Decisions, MayHold, Permissions, ShouldThrottle } from '@embassys/core';
import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
  ToolAnnotations,
} from '@modelcontextprotocol/server';
import type * as z from 'zod';
import type { QuestionsPort } from '../questions.ts';
import type { Presenter } from '../results.ts';

/** Who the request acts for, from the verified access token. */
export interface McpCaller {
  userId: Id<'user'>;
  clientId: string;
  /** The assistant's key as its access token carries it (D198); opens locked accounts it has a copy for. */
  agentKey?: string | null | undefined;
  /**
   * Set when the owner disconnected this assistant (its credential ID, for
   * the page that allows it again). It connects and lists its tools, and
   * every tool call answers how to allow it again.
   */
  disconnected?: { credentialId: string };
  /**
   * The company that makes the assistant, as the request page names it
   * (D142), such as `OpenAI`; null or left out when nothing tells. It decides
   * which tools the deployment hides from it and whether the card names its
   * domain (D251).
   */
  maker?: string | null | undefined;
}

/** `list_grants`' filters. */
export interface AccessQuery {
  role: 'requester' | 'owner';
  status: 'active' | 'revoked' | 'expired' | 'suspended' | null;
  target: string | null;
  template: string | null;
  limit: number;
  cursor: string | null;
}

/** What every tool works with: the server's options, with their defaults filled in. */
export interface McpDeps {
  registry: ConnectorRegistry;
  permissions: Permissions;
  publicUrl: string;
  links: AppLinks;
  viewKind: (capabilityId: string) => string | undefined;
  presentation?: Presenter | undefined;
  remote?:
    | ((
        caller: McpCaller,
        tool: string,
        args: Record<string, unknown>,
      ) => Promise<CallToolResult | null>)
    | undefined;
  listAccess?:
    | ((caller: McpCaller, query: AccessQuery) => Promise<Record<string, unknown>>)
    | undefined;
  waitMs: number;
  decisions: Decisions;
  mayHold: MayHold;
  shouldThrottle?: ShouldThrottle | undefined;
  /** Questions between agents (D259); without them the question tools are not offered. */
  questions?: QuestionsPort | undefined;
}

/** One call: the server, who it acts for, and the MCP request (its signal, the client's answers). */
export interface ToolContext {
  deps: McpDeps;
  caller: McpCaller;
  request: ServerContext;
}

export interface Tool<Schema extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  schema: Schema;
  annotations: ToolAnnotations;
  /** The card's `_meta`, for tools that show it. */
  meta?: Record<string, unknown>;
  /** Whether this server offers it; left out, always. */
  enabled?(registry: ConnectorRegistry): boolean;
  /** The person a call names, as the limiter is told (`mcp.tool`'s `target`); left out, none. */
  target?(args: z.infer<Schema>): string | null;
  /** Runs a call. An `AccessError` it throws is answered as a refusal. */
  handle(ctx: ToolContext, args: z.infer<Schema>): Promise<CallToolResult | InputRequiredResult>;
}

/** A tool, typed by its schema. */
export function defineTool<Schema extends z.ZodObject>(tool: Tool<Schema>): Tool<Schema> {
  return tool;
}

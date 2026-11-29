/** Assistants' webhook subscriptions to MCP events, and the events to send. */
import type { Id } from './ids.ts';

/**
 * The MCP events an assistant can subscribe to (the `ai.embassys/events`
 * extension): a status (`permission.updated`, `execution.updated`,
 * `question.updated`), or questions sent to it (`question.asked`, D259).
 */
export type McpEventName =
  | 'permission.updated'
  | 'execution.updated'
  | 'question.updated'
  | 'question.asked';

/**
 * What a subscription watches: a request, a held read or write, or a
 * question; for `question.asked`, the person whose agent takes questions.
 */
export type McpResourceId = Id<'permission' | 'execution' | 'action' | 'question' | 'user'>;

/**
 * One assistant's webhook subscription to the status of one request or
 * execution. Its ID is derived from the person,
 * the assistant, the event, the resource and the callback URL, so subscribing
 * again refreshes it.
 */
export interface McpSubscription {
  id: Id<'mcpSubscription'>;
  userId: Id<'user'>;
  /** The OAuth client ID of the assistant (the client API's `credential_id`). */
  clientId: string;
  eventName: McpEventName;
  resourceId: McpResourceId;
  /** The permission the resource is or belongs to, so a change to it is seen. */
  permissionId: Id<'permission'> | null;
  callbackUrl: string;
  verifiedAt: Date;
  expiresAt: Date;
  stoppedAt: Date | null;
  /** The status last queued, so the same one is not sent twice. */
  observedStatus: string | null;
  checkedAt: Date;
  createdAt: Date;
}

export interface McpSubscriptionStore {
  get(id: Id<'mcpSubscription'>): Promise<McpSubscription | null>;
  /** Creates or replaces it by ID, with its `whsec_` signing secret sealed by the vault, keeping when it was made. */
  save(
    row: Omit<McpSubscription, 'createdAt'> & { secret: string },
    now: Date,
  ): Promise<McpSubscription>;
  /** Its sealed signing secret, read only to sign or verify a delivery (D117); null when there is none. */
  secret(id: Id<'mcpSubscription'>): Promise<string | null>;
  /** How many of one person's assistant's subscriptions are live at `now`. */
  live(userId: Id<'user'>, clientId: string, now: Date): Promise<number>;
  /** One person's assistant's subscriptions live at `now`, newest first. */
  list(userId: Id<'user'>, clientId: string, now: Date): Promise<McpSubscription[]>;
  /** Stops it and ends its unsent deliveries; false when it was already stopped or is missing. */
  stop(id: Id<'mcpSubscription'>, now: Date): Promise<boolean>;
  /** The live ones watching a resource, or any resource of a permission. */
  watching(
    query: { resourceId: McpResourceId; permissionId: Id<'permission'> | null },
    now: Date,
  ): Promise<McpSubscription[]>;
  /** The live ones checked longest ago, at most `limit`. */
  due(now: Date, limit: number): Promise<McpSubscription[]>;
  /** Records a check at `now` with `status`; true when the status is new, so an event is due. */
  observe(id: Id<'mcpSubscription'>, status: string, now: Date): Promise<boolean>;
}

/** One event to send to a subscription's webhook. */
export interface McpDelivery {
  id: Id<'mcpDelivery'>;
  subscriptionId: Id<'mcpSubscription'>;
  /** The exact JSON sent, kept so every try sends the same bytes. */
  body: string;
  attempts: number;
  nextAttemptAt: Date;
  finishedAt: Date | null;
  createdAt: Date;
}

export interface McpDeliveryStore {
  queue(
    row: { id: Id<'mcpDelivery'>; subscriptionId: Id<'mcpSubscription'>; body: string },
    now: Date,
  ): Promise<McpDelivery>;
  /** Takes up to `limit` due ones: counts the try and holds each until `leaseUntil`. */
  claim(now: Date, leaseUntil: Date, limit: number): Promise<McpDelivery[]>;
  finish(id: Id<'mcpDelivery'>, now: Date): Promise<void>;
  retry(id: Id<'mcpDelivery'>, at: Date): Promise<void>;
}

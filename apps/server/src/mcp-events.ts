/**
 * MCP events: an assistant subscribes a webhook to the status of a request it made
 * (`permission.updated`) or a read or write it started (`execution.updated`),
 * and is sent the status now and each time it changes.
 *
 * Rather than polling every subscription every few seconds, a change to a
 * request or execution checks the subscriptions watching it, after the
 * response, and the scheduled job checks the rest and retries sends (D30,
 * D60). Every check and every send asks again whether the assistant may
 * still see the resource; when it may not, the subscription stops. Bodies
 * carry only identifiers, the status and the time.
 */
import {
  actionStatus,
  canonical,
  readStatus,
  throttled,
  type ShouldThrottle,
  type Vault,
} from '@embassys/core';
import {
  McpEventError,
  RATE_LIMITED_CODE,
  type McpCaller,
  type McpEventsPort,
  type SubscribeParams,
  type UnsubscribeParams,
} from '@embassys/mcp';
import type {
  Action,
  Execution,
  McpEventName,
  McpResourceId,
  McpSubscription,
  Permission,
  Storage,
  Id,
} from '@embassys/storage';
import { idOf, parseId } from '@embassys/storage';
import { isPermissionNews, type DomainEvent } from './events.ts';
import type { Log } from './log.ts';
import { grantStatus, isRequest, requestStatus } from './permission-api.ts';
import {
  CallbackError,
  callbackUrl,
  type PostWebhook,
  signedHeaders,
  signingKey,
  verifyCallback,
} from './webhooks.ts';

/** Each event and the one argument that names what it watches. */
export const EVENTS: Record<McpEventName, string> = {
  'permission.updated': 'request_id',
  'execution.updated': 'execution_id',
};
const DAY_MS = 24 * 60 * 60 * 1000;
/** A subscription's longest and default life. */
const TTL_MS = DAY_MS;
const MAX_SUBSCRIPTIONS = 100;
/** A callback verified this recently with the same secret is not challenged again. */
const VERIFIED_MS = 5 * 60_000;
const LEASE_MS = 30_000;
const MAX_ATTEMPTS = 10;
const CHECKS = 100;
const SENDS = 100;
const SENDS_AFTER_CHANGE = 5;
/** RFC 4122's URL namespace, for `uuid5(NAMESPACE_URL, …)`. */
const NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

const unavailable = () => new McpEventError(-32012, 'Event access unavailable');

/** A name-based UUID (version 5), as Python's `uuid.uuid5`. */
export async function uuid5(namespace: string, name: string): Promise<string> {
  const ns = Uint8Array.from(namespace.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16));
  const text = new TextEncoder().encode(name);
  const input = new Uint8Array(ns.length + text.length);
  input.set(ns);
  input.set(text, ns.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface McpEventsOptions {
  /** Told of each event delivery that will not be tried again (D78). */
  gaveUp?: () => void;
  storage: Storage;
  vault: Vault;
  post: PostWebhook;
  /** Whether a person still has an account here. */
  exists: (userId: Id<'user'>) => Promise<boolean>;
  /** Whether the caller's assistant may still hear of a read or write it started (`Permissions.follows`). */
  follows: (
    caller: Pick<McpCaller, 'userId' | 'clientId'>,
    run: { read: Execution } | { write: Action },
  ) => Promise<boolean>;
  log: Log;
  /** Asked before each test POST to a callback (`webhook`, D136); a refusal sends none. */
  shouldThrottle?: ShouldThrottle | undefined;
  /** Runs work after the response, on the same chain as the server's other news. */
  later: (task: () => Promise<void>) => void;
  /** Tries what is due again at a time, in this background work when that is soon. */
  soon?: (at: Date) => void;
  now?: () => Date;
}

interface Identity {
  id: Id<'mcpSubscription'>;
  name: McpEventName;
  resourceId: McpResourceId;
  url: string;
}

export class McpEvents implements McpEventsPort {
  private readonly options: McpEventsOptions;

  constructor(options: McpEventsOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  // The protocol's methods.

  async list(_caller: McpCaller, cursor: unknown): Promise<Record<string, unknown>> {
    if (cursor !== undefined && cursor !== null)
      throw new McpEventError(-32602, 'Invalid event cursor');
    return {
      events: Object.entries(EVENTS).map(([name, field]) => ({
        name,
        description:
          'Current authorized status on subscription and when it changes. ' +
          'Updates may coalesce. Check status before continuing the original request.',
        delivery: ['webhook'],
        inputSchema: {
          type: 'object',
          properties: { [field]: { type: 'string', format: 'uuid' } },
          required: [field],
          additionalProperties: false,
        },
        payloadSchema: {
          type: 'object',
          properties: {
            [field]: { type: 'string', format: 'uuid' },
            status: { type: 'string' },
          },
          required: [field, 'status'],
          additionalProperties: false,
        },
      })),
    };
  }

  async subscribe(caller: McpCaller, params: SubscribeParams): Promise<Record<string, unknown>> {
    const { storage, vault } = this.options;
    if (params.cursor !== undefined && params.cursor !== null)
      throw new McpEventError(-32602, 'Replay is unavailable; cursor must be null');
    let identity: Identity;
    try {
      identity = await this.identity(caller, params);
      signingKey(params.delivery.secret);
    } catch (error) {
      throw callbackRefusal(error);
    }
    const secret = params.delivery.secret as string;
    let watched = await this.status(caller, identity.name, identity.resourceId, this.now());
    let now = this.now();
    const row = await storage.system.mcpSubscriptions.get(identity.id);
    const live = !!row && !row.stoppedAt && row.expiresAt > now;
    if (
      !live &&
      (await storage.system.mcpSubscriptions.live(caller.userId, caller.clientId, now)) >=
        MAX_SUBSCRIPTIONS
    )
      throw new McpEventError(-32013, 'Subscription limit reached');
    const credential = await storage.system.assistantCredentials.get(
      caller.userId,
      caller.clientId,
    );
    const verified =
      live &&
      now.getTime() - row.verifiedAt.getTime() < VERIFIED_MS &&
      (await this.secretOf(row)) === secret &&
      (!credential?.authorizedAfter || row.verifiedAt >= credential.authorizedAfter);
    let sealed: string;
    try {
      sealed = await vault.seal(secret, `mcp-subscription:${identity.id}`);
    } catch {
      throw new McpEventError(-32603, 'Event secret storage unavailable', {
        reason: 'storage_unavailable',
      });
    }
    if (!verified) {
      // Every test POST counts, failed or not, so a subscribe can't be a way to send them (D136).
      const retryAfter = await throttled(this.options.shouldThrottle, {
        kind: 'webhook',
        userId: caller.userId,
        clientId: caller.clientId,
      });
      if (retryAfter !== null)
        throw new McpEventError(RATE_LIMITED_CODE, 'Rate limited', {
          reason: 'rate_limited',
          retry_after: retryAfter,
        });
      try {
        await verifyCallback(this.options.post, identity.url, secret, identity.id);
      } catch (error) {
        throw callbackRefusal(error);
      }
      now = this.now();
      // Access can change while the callback is being verified.
      watched = await this.status(caller, identity.name, identity.resourceId, now);
    }
    // One stopped or lapsed starts afresh, its unsent events dropped.
    if (row && !live) await storage.system.mcpSubscriptions.stop(row.id, now);
    const expiresAt = new Date(now.getTime() + Math.min(params.ttlMs ?? TTL_MS, TTL_MS));
    await storage.system.mcpSubscriptions.save(
      {
        id: identity.id,
        userId: caller.userId,
        clientId: caller.clientId,
        eventName: identity.name,
        resourceId: identity.resourceId,
        permissionId: watched.permissionId,
        callbackUrl: identity.url,
        secret: sealed,
        verifiedAt: verified ? row.verifiedAt : now,
        expiresAt,
        stoppedAt: null,
        observedStatus: live ? row.observedStatus : null,
        checkedAt: now,
      },
      now,
    );
    // The status now, so an answer given before subscribing is not missed.
    await this.queue(identity.id, identity.name, identity.resourceId, watched.status, now);
    this.options.later(async () => {
      await this.drain(SENDS_AFTER_CHANGE);
    });
    return {
      id: identity.id,
      refreshBefore: expiresAt.toISOString(),
      cursor: null,
      truncated: false,
    };
  }

  async unsubscribe(
    caller: McpCaller,
    params: UnsubscribeParams,
  ): Promise<Record<string, unknown>> {
    let identity: Identity;
    try {
      identity = await this.identity(caller, params);
    } catch (error) {
      if (error instanceof CallbackError)
        throw new McpEventError(-32602, 'Invalid callback', { reason: error.reason });
      throw error;
    }
    // The ID includes the caller, so only their own subscription is found.
    await this.options.storage.system.mcpSubscriptions.stop(identity.id, this.now());
    return {};
  }

  // Watching.

  /** A request or execution changed: checks the subscriptions watching it, or anything of a permission. */
  /** Checks the subscriptions a change may concern (a `DomainEvents` subscriber). */
  async handle(event: DomainEvent): Promise<void> {
    if (isPermissionNews(event)) await this.changed(event.permissionId, event.permissionId);
    else if (event.type === 'execution.changed') await this.changed(event.executionId, null);
  }

  async changed(resourceId: McpResourceId, permissionId: Id<'permission'> | null): Promise<void> {
    const now = this.now();
    for (const row of await this.options.storage.system.mcpSubscriptions.watching(
      { resourceId, permissionId },
      now,
    ))
      await this.check(row, now);
  }

  /** The scheduled job: checks what has not been checked longest, and sends what is due. */
  async jobs(): Promise<{ checked: number; sent: number }> {
    const now = this.now();
    const due = await this.options.storage.system.mcpSubscriptions.due(now, CHECKS);
    for (const row of due) await this.check(row, now);
    return { checked: due.length, sent: await this.drain(SENDS) };
  }

  /** Queues the status if it is new; stops the subscription once its resource is out of reach. */
  private async check(row: McpSubscription, now: Date): Promise<void> {
    let status: string;
    try {
      ({ status } = await this.status(row, row.eventName, row.resourceId, now, row.verifiedAt));
    } catch (error) {
      if (!(error instanceof McpEventError)) throw error;
      await this.options.storage.system.mcpSubscriptions.stop(row.id, now);
      return;
    }
    await this.queue(row.id, row.eventName, row.resourceId, status, now);
  }

  private async queue(
    subscriptionId: Id<'mcpSubscription'>,
    name: McpEventName,
    resourceId: McpResourceId,
    status: string,
    now: Date,
  ): Promise<void> {
    const { storage } = this.options;
    if (!(await storage.system.mcpSubscriptions.observe(subscriptionId, status, now))) return;
    const id = idOf('mcpDelivery', crypto.randomUUID());
    await storage.system.mcpDeliveries.queue(
      {
        id,
        subscriptionId,
        body: canonical({
          eventId: `evt_${id.replace(/-/g, '')}`,
          name,
          timestamp: now.toISOString(),
          cursor: null,
          data: { [EVENTS[name]]: resourceId, status },
        }),
      },
      now,
    );
  }

  // Sending.

  /** Tries up to `limit` due events; returns how many a callback accepted. */
  async drain(limit: number): Promise<number> {
    const { storage } = this.options;
    const now = this.now();
    let sent = 0;
    for (const delivery of await storage.system.mcpDeliveries.claim(
      now,
      new Date(now.getTime() + LEASE_MS),
      limit,
    )) {
      const row = await storage.system.mcpSubscriptions.get(delivery.subscriptionId);
      if (!row || row.stoppedAt || row.expiresAt <= now) {
        await storage.system.mcpDeliveries.finish(delivery.id, now);
        continue;
      }
      try {
        await this.status(row, row.eventName, row.resourceId, now, row.verifiedAt);
      } catch (error) {
        if (!(error instanceof McpEventError)) throw error;
        await storage.system.mcpSubscriptions.stop(row.id, now);
        continue;
      }
      let secret: string;
      try {
        secret = await this.secretOf(row);
      } catch {
        // A key that cannot open it now must not hold up other callbacks.
        await storage.system.mcpDeliveries.retry(delivery.id, new Date(now.getTime() + 60_000));
        this.options.log.warn('mcp_event_delivery.failed', { outcome: 'storage_unavailable' });
        continue;
      }
      const eventId = (JSON.parse(delivery.body) as { eventId: string }).eventId;
      let code: number | null = null;
      let reason = 'none';
      try {
        ({ status: code } = await this.options.post(
          row.callbackUrl,
          delivery.body,
          await signedHeaders(secret, eventId, row.id, delivery.body),
        ));
      } catch (error) {
        reason = error instanceof CallbackError ? error.reason : 'other';
      }
      const after = this.now();
      const accepted = code !== null && code >= 200 && code < 300;
      if (accepted || code === 410 || code === 413 || delivery.attempts >= MAX_ATTEMPTS) {
        await storage.system.mcpDeliveries.finish(delivery.id, after);
        if (!accepted && code !== 410 && code !== 413) this.options.gaveUp?.();
        // Gone: the subscriber wants no more.
        if (code === 410) await storage.system.mcpSubscriptions.stop(row.id, after);
      } else {
        const wait = Math.min(3600, 5 * 2 ** Math.min(delivery.attempts - 1, 10)) * 1000;
        const due = new Date(after.getTime() + wait);
        await storage.system.mcpDeliveries.retry(delivery.id, due);
        this.options.soon?.(due);
      }
      if (accepted) sent++;
      // Never the callback URL, the secret or the body.
      else
        this.options.log.warn('mcp_event_delivery.failed', {
          outcome:
            delivery.attempts >= MAX_ATTEMPTS || code === 410 || code === 413
              ? 'finished'
              : 'retry',
          http_status: code ?? 'none',
          reason,
          attempt: delivery.attempts,
        });
    }
    return sent;
  }

  // Checks.

  /** Its signing secret, read from the store only here (D117). */
  private async secretOf(row: McpSubscription): Promise<string> {
    const sealed = await this.options.storage.system.mcpSubscriptions.secret(row.id);
    if (!sealed) throw new Error('subscription without a signing secret');
    return this.options.vault.open(sealed, `mcp-subscription:${row.id}`);
  }

  /** The subscription's ID and what it watches. */
  private async identity(
    caller: McpCaller,
    params: Pick<SubscribeParams, 'name' | 'arguments' | 'delivery'>,
  ): Promise<Identity> {
    const name = params.name as McpEventName;
    const field = EVENTS[name] as string | undefined;
    if (!Object.hasOwn(EVENTS, name) || !field)
      throw new McpEventError(-32014, 'Unsupported event');
    const keys = Object.keys(params.arguments);
    if (keys.length !== 1 || keys[0] !== field)
      throw new McpEventError(-32602, 'Invalid event filter');
    const resourceId = parseId(['permission', 'execution', 'action'], params.arguments[field]);
    if (!resourceId) throw new McpEventError(-32602, 'Invalid resource ID');
    if (params.delivery.mode !== 'webhook')
      throw new McpEventError(-32014, 'Only webhook delivery is supported');
    const url = callbackUrl(params.delivery.url);
    const resource = resourceId.toLowerCase() as McpResourceId;
    const id = await uuid5(
      NAMESPACE_URL,
      canonical([caller.userId, caller.clientId, name, resource, url]),
    );
    return { id: idOf('mcpSubscription', id), name, resourceId: resource, url };
  }

  /**
   * The status the assistant may see now: the assistant
   * still connected (and, for a subscription, verified since it was last
   * allowed again), and the request its person's or the execution its own.
   * Every refusal is the same `-32012`, so a subscriber learns nothing of
   * why.
   */
  private async status(
    caller: Pick<McpCaller, 'userId' | 'clientId'>,
    name: McpEventName,
    resourceId: McpResourceId,
    now: Date,
    verifiedAt?: Date,
  ): Promise<{ status: string; permissionId: Id<'permission'> | null }> {
    const { storage } = this.options;
    const credential = await storage.system.assistantCredentials.get(
      caller.userId,
      caller.clientId,
    );
    if (
      credential?.revokedAt ||
      (verifiedAt && credential?.authorizedAfter && verifiedAt < credential.authorizedAfter) ||
      !(await this.options.exists(caller.userId))
    )
      throw unavailable();
    if (name === 'permission.updated') {
      // The one ID, looked up as each kind it can be.
      const permission = await storage.system.permissions.get(resourceId as Id<'permission'>);
      if (!permission || permission.holderId !== caller.userId) throw unavailable();
      if (!(await this.options.exists(permission.ownerId))) throw unavailable();
      return { status: permissionStatus(permission, now), permissionId: permission.id };
    }
    const read = await storage.system.executions.get(resourceId as Id<'execution'>);
    if (read) {
      if (read.holderId !== caller.userId || read.clientId !== caller.clientId) throw unavailable();
      if (!(await this.options.follows(caller, { read }))) throw unavailable();
      const status = readStatus(read);
      return {
        status: read.expiresAt <= now && status !== 'rejected' ? 'expired' : status,
        permissionId: read.permissionId,
      };
    }
    const write = await storage.system.actions.get(resourceId as Id<'action'>);
    if (!write || write.holderId !== caller.userId || write.requestedBy !== caller.clientId)
      throw unavailable();
    if (!(await this.options.follows(caller, { write }))) throw unavailable();
    return { status: actionStatus(write, now), permissionId: write.permissionId };
  }
}

/** A request's status in the client API's words: `pending`, `denied`, `withdrawn`, `expired`, then `active` or `revoked`. */
function permissionStatus(permission: Permission, now: Date): string {
  return isRequest(permission) ? requestStatus(permission, now) : grantStatus(permission, now);
}

function callbackRefusal(error: unknown): Error {
  if (error instanceof CallbackError)
    return new McpEventError(
      error.reason === 'invalid_url' || error.reason === 'invalid_secret' ? -32602 : -32015,
      'CallbackEndpointError',
      { reason: error.reason },
    );
  return error as Error;
}

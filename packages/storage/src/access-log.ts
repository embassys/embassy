/** The access log: every capability run, successful or not. */
import type { Id } from './ids.ts';
import type { AutoScores } from './permissions.ts';

/** One capability run, successful or not. Never holds the records returned. */
export interface AccessLogEntry {
  ownerId: Id<'user'>;
  /** Who asked: an OAuth client ID for MCP, `app` for the owner's own apps. */
  actor: string;
  /** The person whose assistant asked; the owner for their own. Null for older entries. */
  requesterId?: Id<'user'> | null;
  /** The permission the call ran under; null for the owner's own data or a refusal before one. */
  permissionId?: Id<'permission'> | null;
  /** The share link the call read through, if any (then no permission and no requester). */
  shareLinkId?: Id<'shareLink'> | null;
  capability: string;
  connectionId: Id<'connection'> | null;
  /** `ok` or a failure reason. */
  outcome: string;
  records: number | null;
  /** The client API's template the call ran, such as `calendar.read@1`, when known. */
  template?: string | null;
  /** The size of what was returned, in bytes; 0 for a refusal. */
  bytes?: number;
  /** How long the call took. */
  latencyMs?: number | null;
  /** The trace ID of the request that made the call. */
  traceId?: string | null;
  /**
   * What the call was, as the client API's access log `action`: `query` (a read), `execute` (a
   * write) or `download` (an attachment). Null for entries from before it
   * was recorded.
   */
  action?: AccessAction | null;
  /**
   * The parts it returned, by the client API's `returned_fields` names: those its
   * permission shared at the time, `attachment` for a download, none for a
   * write or a refusal. Null for entries from before it was recorded.
   */
  fields?: string[] | null;
  /**
   * The server approved this use itself, its tool being set to Auto
   * (D264): the tool and the server's note. Null for any other use.
   */
  auto?: { tool: string; note: string; scores?: AutoScores } | null;
  /** When it happened; now when left out. */
  at?: Date;
}

/** What a use was, as the client API's access log names it. */
export type AccessAction = 'query' | 'execute' | 'download';

export interface AccessLogRecord extends AccessLogEntry {
  id: Id<'accessLogEntry'>;
  at: Date;
  template: string | null;
  bytes: number;
  latencyMs: number | null;
  traceId: string | null;
  action: AccessAction | null;
  fields: string[] | null;
  shareLinkId: Id<'shareLink'> | null;
  auto: { tool: string; note: string; scores?: AutoScores } | null;
}

/** Which entries `AccessLogStore.page` lists. Every filter given must hold. */
export interface AccessLogFilter {
  ownerId?: Id<'user'>;
  requesterId?: Id<'user'>;
  /** Under this permission, or through this share link. */
  permissionId?: Id<'permission' | 'shareLink'>;
  connectionId?: Id<'connection'>;
  /** Only these capabilities. */
  capabilities?: string[];
  /** Only uses by this assistant (`actor`). */
  actor?: string;
  /** Only uses the server approved itself (D264). */
  auto?: boolean;
  /** Only these outcomes. */
  outcomes?: string[];
  /** None of these outcomes. */
  exceptOutcomes?: string[];
  /** From `since` (inclusive) to `until` (exclusive). */
  since?: Date;
  until?: Date;
  /** Only entries older than this one, newest first: where the previous page ended. */
  before?: { at: Date; id: Id<'accessLogEntry'> };
  limit: number;
}

/** One use, for counting: when, its outcome, and the other person. */
export interface AccessUse {
  at: Date;
  outcome: string;
  /** The requester when counting as the owner, the owner when counting as the requester. */
  counterpart: Id<'user'> | null;
  /** Read through a share link. */
  viaLink: boolean;
}

export interface AccessLogStore {
  record(entry: AccessLogEntry): Promise<void>;
  /** The owner's most recent entries, newest first. */
  list(ownerId: Id<'user'>, options?: { limit?: number }): Promise<AccessLogRecord[]>;
  /** What `requesterId`'s assistants asked of other people, newest first. */
  listAsked(requesterId: Id<'user'>, options?: { limit?: number }): Promise<AccessLogRecord[]>;
  /**
   * Every entry from `since` (inclusive) to `until` (exclusive) where the user
   * is the owner, or the requester, optionally under one permission; oldest
   * first. For counting a short window, so it carries no details.
   */
  uses(
    userId: Id<'user'>,
    options: {
      role: 'owner' | 'requester';
      since: Date;
      until: Date;
      permissionId?: Id<'permission' | 'shareLink'>;
    },
  ): Promise<AccessUse[]>;
  /**
   * The entries that ran under a permission or through a share link and match
   * `filter`, newest first, the ID breaking ties. The owner's own uses, under
   * no permission, are not listed.
   */
  page(filter: AccessLogFilter): Promise<AccessLogRecord[]>;
  /** When each of `requesterId`'s assistants (by `actor`) last asked for anything. */
  lastUses(requesterId: Id<'user'>): Promise<Map<string, Date>>;
  /**
   * When each assistant (by `actor`) last used each of these permissions
   * successfully, keyed `<permissionId> <actor>`; with `party`, only the uses
   * where they are the owner or the person who asked.
   */
  lastUsesOn(permissionIds: Id<'permission'>[], party?: Id<'user'>): Promise<Map<string, Date>>;
}

/** Clearing what expired, for the scheduled job. */

/** How many rows one sweep deleted or ended, by kind. */
export interface SweepReport {
  connectionAttempts: number;
  invites: number;
  nonces: number;
  reservedUsernames: number;
  rateLimits: number;
  /** Requests nobody answered in time, marked `expired`. */
  requests: number;
  /** Held writes nobody confirmed in time, marked `expired` with their inputs dropped. */
  actions: number;
  /**
   * Kept reads that expired: their IDs dropped, or the row deleted for a read
   * of one's own accounts, which no request follows.
   */
  executions: number;
  /** Device asks and their encrypted answers, after 7 days. */
  deviceAsks: number;
  /** Notifications after 90 days, and a cleared reconnect after a day, so a new one is news. */
  notifications: number;
  /** Finished sends to phones, after 7 days. */
  pushDeliveries: number;
  /** Subscriptions stopped or expired a week ago, and their deliveries. */
  mcpSubscriptions: number;
  /** Event deliveries finished a week ago. */
  mcpDeliveries: number;
  /** Questions a week after they lapsed, or were decided or answered, with their answers (D259). */
  questions: number;
  sessions: number;
  verifications: number;
  accessTokens: number;
  refreshTokens: number;
  clientAssertions: number;
  /** Assistants registered or stored from a metadata document that nobody let in, after a day (D132). */
  assistants: number;
  /** Permissions that ended whose copies of account keys (Rows B and H) were deleted (D203). */
  accountCopies: number;
  /**
   * Assistants' keys no token can carry any more, unused for longer than
   * the longest refresh token, with the copies locked to them (D203).
   */
  agentKeys: number;
  /** Staged attachment uploads that expired before they were used or whose held write lapsed. */
  uploads: number;
}

/**
 * How long an assistant's key goes unused before the sweep deletes it
 * (D203): a day past the longest refresh token that can carry it, which
 * `@embassys/auth` sets from this.
 */
export const AGENT_KEY_IDLE_DAYS = 31;

/** Clears what expired, for the scheduled job (D30). Reads already skip expired rows. */
export interface CleanupStore {
  /**
   * Deletes rows that expired before `now` and ends requests and held writes
   * that lapsed, at most `limit` of each kind. Rate-limit counters go a day
   * after their window started, since no window is longer than that.
   */
  sweep(now: Date, limit: number): Promise<SweepReport>;
  /**
   * The earliest time something waits for the job: a send due to be tried
   * again, or a request or a held read or write that lapses. Null when
   * nothing waits; a time already past when something is overdue.
   */
  nextDue(): Promise<Date | null>;
}

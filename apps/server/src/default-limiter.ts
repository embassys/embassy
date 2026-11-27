/**
 * The default limiter (D136): the server's own `shouldThrottle`, used only
 * when the deployment passes none (`security.throttle`), so a server deployed
 * from a button has a ceiling on what one account, one person asking from
 * another server or one other server can make it do. It counts by business
 * entity only (D134): an account, an asking server and the person asking
 * there, the person emailed. Its numbers are Envoy's, settings the admin
 * changes on the admin page and a headless deployment by its variables
 * (`limits`); 0 turns one off.
 *
 * Counters are rows in the database (`RateLimitStore.charge`), so every
 * instance shares them, on Workers and Lambda too: one statement per check,
 * fixed windows, swept when their window ends. Each instance remembers a key
 * it refused until its window ends, so a refused caller costs no database.
 * When the database fails, the call goes through (`throttled`).
 *
 * Embassy's own notification caps (`requestEmailsPerAskerPerHour`,
 * `pushesPerAskerPerHour`) are settings beside these, but apply with any
 * limiter (`./notifications.ts`).
 */
import type { LimitedCall, ShouldThrottle } from '@embassys/core';
import type { Id, RateBucket, RateLimitStore } from '@embassys/storage';

/** Every limit and its default; Envoy's numbers. */
export const DEFAULT_LIMITS = {
  /** MCP tool calls by one account's assistants, a minute and an hour. */
  toolCallsPerMinute: 300,
  toolCallsPerHour: 10_000,
  /**
   * New people one account's assistants ask, a day and a week: guests and
   * accounts alike, by the address or username asked. Asking someone again
   * within 30 days is free, and so is asking oneself.
   */
  newPeoplePerDay: 20,
  newPeoplePerWeek: 100,
  /** Calls held open for an answer, a minute: for one account, and for everyone on one other server. */
  waitsPerMinute: 10,
  serverWaitsPerMinute: 10,
  /** Calls another server sends, a minute: all of them, and those of one person asking there. */
  serverCallsPerMinute: 1000,
  serverPersonCallsPerMinute: 300,
  /** Request emails to someone who never signed in here, a day, whoever asks. */
  guestEmailsPerDay: 5,
  /** Test POSTs to an assistant's webhooks for one account, an hour. */
  webhookTestsPerHour: 60,
  /** Request emails to one person about one person asking, an hour (with any limiter). */
  requestEmailsPerAskerPerHour: 5,
  /** Pushes to one person about one person asking, an hour (with any limiter). */
  pushesPerAskerPerHour: 20,
} as const;

export type LimitName = keyof typeof DEFAULT_LIMITS;
export type LimitSettings = Record<LimitName, number>;
export const LIMIT_NAMES = Object.keys(DEFAULT_LIMITS) as LimitName[];

/** The highest number a limit may be set to. */
export const MAX_LIMIT = 10_000_000;

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
/** How long asking the same person again stays free, as Envoy's. */
const SEEN_SECONDS = 30 * DAY;
/** At most this many refused keys remembered per instance; the oldest goes first. */
const MAX_REMEMBERED = 10_000;

interface Bucket extends RateBucket {
  limit: number;
}

export interface DefaultLimiterOptions {
  limits: LimitSettings;
  store: RateLimitStore;
  /** A keyed hash of who is asked (`Keyring.hashAddress`), so the table holds no address. */
  hash: (text: string) => Promise<string>;
  /** Whether `target` is the asker's own address or username. */
  isSelf: (userId: Id<'user'>, target: string) => Promise<boolean>;
  now?: () => Date;
}

export function defaultLimiter(options: DefaultLimiterOptions): ShouldThrottle {
  const { limits, store } = options;
  const now = () => options.now?.() ?? new Date();
  /** Keys refused, until their window ends, in milliseconds. */
  const refused = new Map<string, number>();

  const bucket = (name: LimitName, key: string, windowSeconds: number): Bucket[] =>
    limits[name] > 0 ? [{ key: `limit:${key}`, windowSeconds, limit: limits[name] }] : [];

  /** Refused still: the seconds until the last of them ends, from memory. */
  function remembered(buckets: Bucket[], at: number): number | null {
    let until = 0;
    for (const { key } of buckets) {
      const end = refused.get(key);
      if (end === undefined) continue;
      if (end <= at) refused.delete(key);
      else until = Math.max(until, end);
    }
    return until ? (until - at) / 1000 : null;
  }

  function remember(key: string, end: number): void {
    refused.delete(key);
    if (refused.size >= MAX_REMEMBERED) refused.delete(refused.keys().next().value!);
    refused.set(key, end);
  }

  /** Counts one on every bucket at once; the seconds until each over its limit has ended, or null. */
  async function charge(buckets: Bucket[]): Promise<number | null> {
    if (!buckets.length) return null;
    const at = now();
    const held = remembered(buckets, at.getTime());
    if (held !== null) return held;
    const counts = await store.charge(buckets, at);
    let until = 0;
    counts.forEach(({ key, count, endsAt }, i) => {
      if (count <= buckets[i]!.limit) return;
      remember(key, endsAt.getTime());
      until = Math.max(until, endsAt.getTime());
    });
    return until ? (until - at.getTime()) / 1000 : null;
  }

  /** The first ask of someone in 30 days takes one of the account's new people. */
  async function newPerson(userId: Id<'user'>, target: string): Promise<number | null> {
    const budget = [
      ...bucket('newPeoplePerDay', `people:${userId}:d`, DAY),
      ...bucket('newPeoplePerWeek', `people:${userId}:w`, 7 * DAY),
    ];
    if (!budget.length) return null;
    const seen = `limit:seen:${userId}:${await options.hash(target)}`;
    if ((await store.count(seen, SEEN_SECONDS, now())) > 0) return null;
    if (await options.isSelf(userId, target)) return null;
    const wait = await charge(budget);
    // Only once it is let through, so a refused ask is not free next time.
    if (wait === null) await store.hit(seen, SEEN_SECONDS, now());
    return wait;
  }

  return async (call: LimitedCall) => {
    switch (call.kind) {
      case 'mcp.tool': {
        const wait = await charge([
          ...bucket('toolCallsPerMinute', `tool:${call.userId}:m`, MINUTE),
          ...bucket('toolCallsPerHour', `tool:${call.userId}:h`, HOUR),
        ]);
        const target = call.target?.trim().toLowerCase();
        return wait !== null || !target ? wait : newPerson(call.userId, target);
      }
      case 'wait':
        // Everyone on one other server shares its budget, so new handles there gain nothing.
        return call.server === null
          ? charge(bucket('waitsPerMinute', `wait:${call.userId}`, MINUTE))
          : charge(bucket('serverWaitsPerMinute', `wait:server:${call.server}`, MINUTE));
      case 'federation':
        return charge([
          ...bucket('serverCallsPerMinute', `server:${call.server}`, MINUTE),
          ...bucket('serverPersonCallsPerMinute', `server:${call.server}:${call.handle}`, MINUTE),
        ]);
      case 'email':
        // People who signed in here chose to hear of requests; Embassy's own caps still apply.
        return call.signedIn
          ? null
          : charge(bucket('guestEmailsPerDay', `email:${call.userId}`, DAY));
      case 'webhook':
        return charge(bucket('webhookTestsPerHour', `webhook:${call.userId}`, HOUR));
      default:
        return null;
    }
  };
}

/** What each person was told, and the sends to their phones. */
import type { Id } from './ids.ts';

/**
 * What a notification is about, as the phone apps know it: the four a
 * person is shown, and the two silent wake-ups of one install.
 */
export type NotificationKind =
  | 'request_received'
  | 'review_waiting'
  | 'connection_needs_reauth'
  | 'request_approved'
  | 'request_denied'
  | 'location_request'
  | 'calendar_request'
  /** One use of a share link, told to its owner as it happens (D148). */
  | 'share_link_used'
  /** Central changed this server's settings, told to every admin (D149). */
  | 'server_settings_changed'
  /** A browser or phone asks to be one of the person's devices, told to their phones (D230). */
  | 'device_join'
  /** An agent's sign-in asks the person's phone to unlock their accounts for it (D231). */
  | 'agent_sign_in'
  /** Someone's agent asks the person's agents a question, which waits for them to approve it (D259). */
  | 'question_received';

/**
 * Something one person is told once: a request
 * waiting for them, a write or read to check, an account to sign in to again,
 * the answer to their request, or an ask of their phone. One row per person,
 * kind and subject, so the same news is never sent twice; `resolvedAt` marks
 * when it stopped waiting, so the phones that showed it clear it.
 */
export interface Notification {
  id: Id<'notification'>;
  userId: Id<'user'>;
  kind: NotificationKind;
  /** `permission_request`, `execution`, `connection` or `device_ask`. */
  subjectType: string;
  subjectId: string;
  /** Who the news is about (the requester, or the owner who answered), for the throttle. */
  aboutId: Id<'user'> | null;
  /** Names and the kind of access only, never a request's purpose or inputs. */
  payload: Record<string, unknown>;
  createdAt: Date;
  resolvedAt: Date | null;
  /** When its phones were sent a clear. */
  clearedAt: Date | null;
  /** When the request email went, or was passed over. */
  emailSentAt: Date | null;
}

export type NewNotification = Omit<
  Notification,
  'id' | 'createdAt' | 'resolvedAt' | 'clearedAt' | 'emailSentAt'
>;

export interface NotificationStore {
  /** Records it at `now`, or null when that person was already told this kind about this subject. */
  record(notification: NewNotification, now: Date): Promise<Notification | null>;
  get(id: Id<'notification'>): Promise<Notification | null>;
  /** The notifications about a subject that still wait. */
  open(subjectId: string): Promise<Notification[]>;
  /** The oldest notifications of these kinds that still wait, at most `limit`. */
  waiting(kinds: NotificationKind[], limit: number): Promise<Notification[]>;
  /** One person's notifications of these kinds that still wait, newest first, at most `limit`. */
  openFor(userId: Id<'user'>, kinds: NotificationKind[], limit: number): Promise<Notification[]>;
  /** Marks one stopped waiting: the row, or null when it already had. */
  resolve(id: Id<'notification'>, now: Date): Promise<Notification | null>;
  /** Marks that its phones were sent a clear. */
  cleared(id: Id<'notification'>, now: Date): Promise<void>;
  /**
   * How many of `kinds` a person got since `since`, besides `exceptId`, and
   * how many of those were about `aboutId`: the push throttle.
   */
  recent(query: {
    userId: Id<'user'>;
    kinds: NotificationKind[];
    since: Date;
    aboutId: Id<'user'> | null;
    exceptId: Id<'notification'>;
  }): Promise<{ all: number; about: number }>;
  /** The app badge: requests waiting for the person plus what waits for their check. */
  badge(userId: Id<'user'>, now: Date): Promise<number>;
  /** The oldest of `kinds` still waiting, not yet emailed and made after `since`, at most `limit`. */
  emailsDue(kinds: NotificationKind[], since: Date, limit: number): Promise<Notification[]>;
  /** Marks one emailed at `now`; false when it already was, so only one sender sends it. */
  emailed(id: Id<'notification'>, now: Date): Promise<boolean>;
  /** Unmarks one whose email failed, so a later pass tries again. */
  unemailed(id: Id<'notification'>): Promise<void>;
  /** How many of `kinds` about `aboutId` were emailed to a person since `since`: the email throttle. */
  emailedSince(query: {
    userId: Id<'user'>;
    kinds: NotificationKind[];
    since: Date;
    aboutId: Id<'user'>;
  }): Promise<number>;
}

/** One send to one phone: a notification to show, or one to clear. */
export interface PushDelivery {
  id: Id<'pushDelivery'>;
  notificationId: Id<'notification'>;
  deviceId: Id<'pushDevice'>;
  action: 'show' | 'clear';
  attempts: number;
  /** When it is next due; while a send is under way, when another may take it over. */
  nextAttemptAt: Date;
  finishedAt: Date | null;
  outcome: string | null;
  createdAt: Date;
}

export interface PushDeliveryStore {
  /** Queues sends, each due at once. */
  queue(
    rows: {
      notificationId: Id<'notification'>;
      deviceId: Id<'pushDevice'>;
      action: 'show' | 'clear';
    }[],
    now: Date,
  ): Promise<PushDelivery[]>;
  /**
   * Takes up to `limit` due sends (only `ids`, when given): counts the attempt
   * and holds each until `leaseUntil`, so no one else sends it meanwhile.
   */
  claim(
    now: Date,
    leaseUntil: Date,
    limit: number,
    ids?: Id<'pushDelivery'>[],
  ): Promise<PushDelivery[]>;
  /** Ends a send with its outcome. */
  finish(id: Id<'pushDelivery'>, outcome: string, now: Date): Promise<void>;
  /** Tries a send again at `at`. */
  retry(id: Id<'pushDelivery'>, at: Date, outcome: string): Promise<void>;
  /** Ends a notification's shows not yet tried, which no longer need sending. */
  drop(notificationId: Id<'notification'>, outcome: string, now: Date): Promise<void>;
  /** The devices a notification was tried on, to clear it there. */
  shown(notificationId: Id<'notification'>): Promise<Id<'pushDevice'>[]>;
}

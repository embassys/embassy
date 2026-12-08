/**
 * Push notifications to the phone apps, in the kinds, wording and sealed body
 * the Embassys apps read (docs/compatibility.md), sent when the change happens
 * rather than by a worker that polls (D30).
 *
 * The notifier hears of each change that makes news as a domain event
 * (`./events.ts`, D96), so every path that asks, decides, holds or reconnects
 * is seen without the core knowing about notifications. Each change re-reads
 * the subject and records what it now means, once per person, kind and subject (`notifications`), then queues a
 * sealed send to each of that person's phones (`push_deliveries`), and sends
 * a clear to every phone that showed one once it stops waiting. Sends go
 * straight to Apple and Google (D143); a server with no push credentials
 * records news but sends no push. A new request is also emailed to its owner from the same row.
 * The scheduled job resolves what lapsed with time
 * and retries failed sends and emails.
 */
import { settingsChanges, type Mail } from '@embassys/mail';
import { actionStatus, sealPush, SealError, throttled, type ShouldThrottle } from '@embassys/core';
import type {
  Action,
  Connection,
  DeviceAsk,
  DeviceJoin,
  Execution,
  NewNotification,
  Notification,
  NotificationKind,
  Permission,
  PushDelivery,
  PushDevice,
  PushGroup,
  ShareLink,
  Storage,
  Id,
} from '@embassys/storage';
import { idOf, parseId, questionStatus } from '@embassys/storage';
import type { PushChannel, PushResult } from './push/index.ts';
import { isPermissionNews, type DomainEvent } from './events.ts';
import type { Asker } from './asker.ts';
import type { GuestNote } from './guests.ts';
import type { Log } from './log.ts';
import catalog from '../../../contracts/catalog/catalog.json' with { type: 'json' };

const MINUTE_MS = 60_000;

/** A string from a notification's payload, else empty. */
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A notification this old is no longer worth interrupting anyone for. */
const STALE_MS = DAY_MS;
/** A phone ask lasts only while somebody waits for its answer. */
const ASK_STALE_MS = 120_000;
/** While a send is under way, nobody else takes it; then another may. */
const LEASE_MS = 30_000;
const MAX_ATTEMPTS = 8;
/** The backoff: 5 seconds after the first try, doubling to at most an hour (D59). */
const retryMs = (attempts: number) => Math.min(HOUR_MS, 5_000 * 2 ** (attempts - 1));
/** Per recipient in any hour, beyond which news is recorded but not pushed. */
const PER_USER_PER_HOUR = 30;
/** Per person asking, an hour, unless the settings say otherwise (D136); 0 is no cap. */
const PER_ASKER = { emails: 5, pushes: 20 };
/** Answers older than this are history, not news. */
const ANSWER_WINDOW_MS = DAY_MS;
/** How long an unsent request email is still worth sending. */
const EMAIL_FRESH_MS = HOUR_MS;
/** Emails tried at once by the scheduled job, and after each change. */
const EMAILS = 20;
const EMAILS_AFTER_CHANGE = 2;
/** Sends taken at once by the scheduled job, and after each change. */
const DRAIN = 100;
const DRAIN_AFTER_CHANGE = 3;
/** What `waiting` re-checks at a time. */
const RECHECK = 200;

/** One ask to join, as a notification names it: the asking key and when it asked. */
function joinSubject(join: DeviceJoin | null): string | null {
  return join ? `${join.credentialId}@${join.createdAt.getTime()}` : null;
}

/** Shown by the phone when it cannot open the sealed text, with the brand's name (D113). */
export const fallbackText = (brand: string) => `Something needs you in ${brand}`;

type Level = 'time-sensitive' | 'active' | 'passive' | 'background';

/** Each kind's group, what the app shows and interruption level, as the apps expect them. */
const EVENTS: Record<NotificationKind, { group: PushGroup | null; show: string; level: Level }> = {
  request_received: { group: 'needs_you', show: 'request', level: 'time-sensitive' },
  review_waiting: { group: 'needs_you', show: 'review', level: 'time-sensitive' },
  connection_needs_reauth: { group: 'needs_you', show: 'reconnect', level: 'active' },
  request_approved: { group: 'updates', show: 'update', level: 'passive' },
  request_denied: { group: 'updates', show: 'update', level: 'passive' },
  // Never shown: wakes the one install that answers, whatever its groups.
  location_request: { group: null, show: 'locate', level: 'background' },
  calendar_request: { group: null, show: 'calendar', level: 'background' },
  // Shown as the apps show an answer: quietly, in the updates group (D148).
  share_link_used: { group: 'updates', show: 'update', level: 'passive' },
  // Not quiet: a change nobody made on the portal is to be noticed (D149).
  server_settings_changed: { group: 'updates', show: 'update', level: 'active' },
  // An ask to join waits ten minutes for a device to approve it (D230).
  device_join: { group: 'needs_you', show: 'device_join', level: 'time-sensitive' },
  // An agent's sign-in waits five minutes for a phone to unlock the accounts (D231).
  agent_sign_in: { group: 'needs_you', show: 'agent_sign_in', level: 'time-sensitive' },
  // A question for the person's agents waits for them to approve it (D259); shown as a request.
  question_received: { group: 'needs_you', show: 'request', level: 'time-sensitive' },
};

/** What the app opens for each kind. */
const TARGETS: Record<NotificationKind, string> = {
  request_received: 'request',
  review_waiting: 'review',
  connection_needs_reauth: 'connection',
  request_approved: 'sent_request',
  request_denied: 'sent_request',
  location_request: 'location_ask',
  calendar_request: 'calendar_ask',
  share_link_used: 'share_link',
  server_settings_changed: 'server_settings',
  device_join: 'advanced_protection',
  agent_sign_in: 'agent_sign_in',
  question_received: 'question',
};

const ASKS: NotificationKind[] = ['location_request', 'calendar_request'];
/** Settings notices shown at once on the admin's Home. */
const NOTICES = 5;
const THROTTLED: NotificationKind[] = ['request_received', 'review_waiting', 'question_received'];
/** What can stop waiting; answers never do. */
const WAITS: NotificationKind[] = [
  'request_received',
  'review_waiting',
  'connection_needs_reauth',
  'device_join',
  'agent_sign_in',
  'question_received',
  ...ASKS,
];

interface Words {
  asks?: string;
  theirs?: string;
  review?: string;
}

const CAPABILITIES = new Map(
  (catalog.capabilities as { id: string; present?: Record<string, unknown> }[]).map((c) => [
    c.id,
    c.present ?? {},
  ]),
);

/**
 * A contract's words from the catalog's `present`: its capability's, with
 * those the contract overrides.
 */
export function wording(contract: string): Words {
  const operation = (catalog.contracts as Record<string, string>)[contract];
  const present = (operation && CAPABILITIES.get(operation)) || {};
  const own = ((present.contracts as Record<string, Words> | undefined) ?? {})[contract] ?? {};
  const { asks, theirs, review } = { ...(present as Words), ...own };
  return { asks, theirs, review };
}

function possessive(name: string): string {
  return name.endsWith('s') ? `${name}’` : `${name}’s`;
}

/** The line a phone shows: names and the kind of access only. */
export function pushText(kind: NotificationKind, payload: Record<string, unknown>): string {
  const words = wording(text(payload.template));
  const own = Boolean(payload.self || payload.yours);
  const whose = own ? 'Your' : possessive(text(payload.name) || 'Someone');
  // Who asks as checked, beside the name they chose (D139).
  const address = text(payload.address);
  const checked = own || !address ? '' : ` (${address}${payload.server ? ', another server' : ''})`;
  switch (kind) {
    case 'request_received':
      return `${whose} assistant${checked} asks to ${words.asks ?? 'access your data'}`;
    case 'review_waiting':
      return `${whose} assistant${checked} ${
        payload.action
          ? (words.review ?? 'has an action for you to confirm')
          : 'has results for you to check'
      }`;
    case 'connection_needs_reauth': {
      const people = Number(payload.people ?? 0);
      const paused =
        people === 1 ? '1 person’s access is paused' : `${people} people’s access is paused`;
      return `Sign in to ${text(payload.account)} again. ${paused}`;
    }
    case 'request_approved':
    case 'request_denied': {
      const verb = kind === 'request_approved' ? 'approved' : 'declined';
      const what = words.theirs ? `your request to ${words.theirs}` : 'your request';
      return `${text(payload.name)} ${verb} ${what}`;
    }
    case 'share_link_used': {
      const label = text(payload.label);
      const link = label ? `Your link “${label}”` : 'Your share link';
      const reader = text(payload.reader) ? ` by ${text(payload.reader)}` : '';
      const max = Number(payload.max_uses ?? 0);
      const count = max ? `: ${Number(payload.uses)} of ${max} uses` : '';
      return `${link} was just opened${reader}${count}`;
    }
    case 'server_settings_changed':
      return settingsChangedText(payload);
    case 'device_join':
      return `${text(payload.name) || 'A new device'} asks to be one of your devices. Approve it with the code it shows`;
    case 'agent_sign_in':
      return `${text(payload.name) || 'An agent'} wants to connect. Approve it with the number on your screen`;
    case 'question_received':
      return own
        ? `Your ${text(payload.agent) || 'assistant'} has a question for your other agents`
        : `${whose} assistant${checked} has a question for your agents`;
    default:
      throw new Error(`no push wording for ${kind}`);
  }
}

/** One kind of data on a connection, as the apps know it. */
export interface AccountProduct {
  /** The id the apps open it by (`envoyConnectionId`). */
  id: string;
  kind: string;
  /** What to call it: the account's label, else the connector's name. */
  name: string;
}

export interface NotifierOptions {
  /** Told of each push that will not be tried again (D78). */
  gaveUp?: () => void;
  storage: Storage;
  /** Apple and Google, straight from this server (D143); null with no credentials, so nothing is sent. */
  channel: PushChannel | null;
  /** This server's name on central, which the sealed body names as `tenant` (docs/compatibility.md). */
  tenant: string | null;
  /** The brand's name, in what the phone shows when it cannot open a notification (D113). */
  brandName: string;
  /** The name an assistant registered, for a question's push (D259). */
  clientName?: (clientId: string) => Promise<string | null>;
  /** A person's name as the apps show it. */
  nameOf: (userId: Id<'user'>) => Promise<string | null>;
  /**
   * Who asks, as the server checked it, shown next to the name they chose
   * (D139); left out, the name only.
   */
  askerOf?: (userId: Id<'user'>) => Promise<Asker | null>;
  /** The client API's contract for a capability and its inputs, such as `calendar.read@1`. */
  templateOf: (capability: string, input: Record<string, unknown> | undefined) => string;
  /** The kind of data a capability reads or writes. */
  kindOf: (capability: string) => string | null;
  /** The kinds of data still connected on a connection, as the apps know them. */
  productsOf: (connection: Connection) => Promise<AccountProduct[]>;
  /** How long a phone's session lasts; a device not seen within it gets nothing. */
  sessionMs: number;
  /** This server's email, or null when it sends none. */
  mail: () => { send(mail: Mail): Promise<void> } | null;
  /** Where a person is emailed, or null when they cannot be. */
  emailOf: (userId: Id<'user'>) => Promise<string | null>;
  /** Whether a person has a sign-in of their own (a password or a provider's); left out, everyone does. */
  signsIn?: (userId: Id<'user'>) => Promise<boolean>;
  /** The deployment's limiter, asked before each request email. */
  shouldThrottle?: ShouldThrottle | undefined;
  /**
   * At most this many request emails and pushes an hour to one person about
   * one person asking (`requestEmailsPerAskerPerHour`, `pushesPerAskerPerHour`,
   * D136); 0 is no cap. Pushes stay at 30 an hour per recipient in all.
   */
  perAsker?: { emails: number; pushes: number };
  /** The server of a person asking from another server (their stand-in's); null for someone here. */
  serverOf?: (userId: Id<'user'>) => Promise<string | null>;
  /**
   * The email for a request to a guest with no sign-in of their own (D129),
   * in place of the request email; null sends none.
   */
  guestMail?: (note: GuestNote) => Promise<Mail | null>;
  /** Where the email about a change central made to the settings links to: the admin's Server page. */
  settingsUrl?: () => string;
  /** What a request's email links to: its page in the web app, signing in its owner when they have no sign-in yet. */
  requestUrl: (id: string, ownerId: Id<'user'>) => string | Promise<string>;
  /** MCP events (D60): their sends due are tried after each change, as pushes are. */
  events?: { drain(limit: number): Promise<number> };
  log: Log;
  /** Waits before a quick retry; tests pass their own. */
  sleep?: (ms: number) => Promise<void>;
  /** Whether a send due again within 25 seconds is retried in the same background work; on unless false. */
  quickRetries?: boolean;
  now?: () => Date;
}

/**
 * A send due again this soon is tried again in the same background work
 * (after 5, 10 and 20 seconds); later ones wait for the next job (D59). Hosts keep work after a response for about 30 seconds.
 */
const SOON_MS = 25_000;

function slug(templateRef: string): string {
  return templateRef.split('@', 1)[0]!;
}

/** A change central made to the settings, in the words the phones and the web app show (D149). */
export function settingsChangedText(payload: Record<string, unknown>): string {
  const changed = settingsChanges({
    acceptsExternal:
      typeof payload.accepts_external === 'boolean' ? payload.accepts_external : undefined,
    signupApproval:
      payload.signup_approval === 'auto' || payload.signup_approval === 'manual'
        ? payload.signup_approval
        : undefined,
  });
  return `This server was changed from the Embassys portal: ${changed.join(', and ')}. If nobody here did this, tell Embassys`;
}

export class Notifier {
  private readonly options: NotifierOptions;
  private chain: Promise<void> = Promise.resolve();
  /** Quick retries waiting to run. */
  private readonly soon = new Set<Promise<void>>();
  /** Quick retries so far of each request email that failed, in this instance. */
  private readonly emailTries = new Map<string, number>();

  constructor(options: NotifierOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * Runs `task` after the ones before it, so news about one subject is
   * recorded in the order it happened; a failure is logged and the change
   * stands, as the scheduled job checks again.
   */
  later(task: () => Promise<void>): void {
    this.chain = this.chain
      .then(task)
      .then(async () => {
        await this.emails(EMAILS_AFTER_CHANGE);
        await this.drain(DRAIN_AFTER_CHANGE);
        await this.options.events?.drain(DRAIN_AFTER_CHANGE);
      })
      .catch((error: unknown) => {
        this.options.log.error('notification.failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /** Settles once every change so far is recorded and its sends tried, quick retries included. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await Promise.all([chain, ...this.soon]);
      if (chain === this.chain && this.soon.size === 0) return;
    }
  }

  /** Tries what is due again at `at` in this background work, when that is within `SOON_MS`. */
  retrySoon(at: Date): void {
    if (this.options.quickRetries === false) return;
    const wait = at.getTime() - this.now().getTime();
    if (wait > SOON_MS) return;
    const sleep =
      this.options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    const retry: Promise<void> = sleep(Math.max(0, wait)).then(() => {
      this.soon.delete(retry);
      // A change with nothing to record: the chain then sends what is due.
      this.later(async () => {});
    });
    this.soon.add(retry);
  }

  /** The scheduled job: what stopped waiting with time, and sends and emails due again. */
  async jobs(): Promise<{ resolved: number; sent: number; emailed: number }> {
    await this.idle();
    let resolved = 0;
    for (const note of await this.options.storage.system.notifications.waiting(WAITS, RECHECK))
      if (!(await this.waits(note)) && (await this.resolve(note))) resolved++;
    const emailed = await this.emails(EMAILS);
    return { resolved, sent: await this.drain(DRAIN), emailed };
  }

  // What each change means.

  /** What a change means for the phones and inboxes (a `DomainEvents` subscriber). */
  async handle(event: DomainEvent): Promise<void> {
    if (isPermissionNews(event)) return this.permission(event.permissionId);
    switch (event.type) {
      case 'execution.changed':
        return this.execution(event.executionId);
      case 'reviews.changed':
        return this.recheck(['review_waiting']);
      case 'connection.changed':
        return this.connection(event.connectionId);
      case 'deviceAsk.added':
        return this.ask(event.ask);
      case 'deviceAsk.settled':
        return this.settle(event.askId);
      case 'question.changed':
        return this.question(event.questionId);
    }
  }

  /** A question for someone's agents was asked, or stopped waiting for them (D259). */
  async question(id: Id<'question'>): Promise<void> {
    const question = await this.options.storage.system.questions.get(id);
    if (!question || questionStatus(question, this.now()) !== 'pending') return this.settle(id);
    await this.record({
      userId: question.ownerId,
      kind: 'question_received',
      subjectType: 'agent_question',
      subjectId: question.id,
      aboutId: question.askerId,
      payload: {
        requester_id: question.askerId,
        ...(await this.asker(question.askerId)),
        self: question.askerId === question.ownerId,
        agent: (await this.options.clientName?.(question.askerClientId)) ?? null,
      },
    });
  }

  /** A request was made or decided. */
  async permission(id: Id<'permission'>): Promise<void> {
    const { storage } = this.options;
    const permission = await storage.system.permissions.get(id);
    if (!permission) return this.settle(id);
    const now = this.now();
    if (permission.status === 'pending' && permission.requestExpiresAt > now) {
      await this.record({
        userId: permission.ownerId,
        kind: 'request_received',
        subjectType: 'permission_request',
        subjectId: permission.id,
        aboutId: permission.holderId,
        payload: {
          requester_id: permission.holderId,
          ...(await this.asker(permission.holderId)),
          self: permission.holderId === permission.ownerId,
          template: slug(this.template(permission)),
        },
      });
      return;
    }
    await this.settle(id);
    const decided = permission.decidedAt;
    const answer =
      permission.status === 'approved'
        ? 'request_approved'
        : permission.status === 'denied'
          ? 'request_denied'
          : null;
    // An owner's own assistant asking needs no news of the owner's own answer.
    if (
      !answer ||
      !decided ||
      permission.holderId === permission.ownerId ||
      now.getTime() - decided.getTime() > ANSWER_WINDOW_MS
    )
      return;
    await this.record({
      userId: permission.holderId,
      kind: answer,
      subjectType: 'permission_request',
      subjectId: permission.id,
      aboutId: permission.ownerId,
      payload: {
        owner_id: permission.ownerId,
        name: (await this.options.nameOf(permission.ownerId)) ?? 'Someone',
        template: slug(this.template(permission)),
      },
    });
  }

  /**
   * A share link was used: its owner is told of each use as it happens, so
   * one they didn't expect, from a link forwarded or leaked, is seen at once
   * (D148). One notice per use, about the link and how many uses it has left.
   */
  async linkUsed(link: ShareLink, readerId: Id<'user'> | null): Promise<void> {
    const reader = readerId ? await this.options.nameOf(readerId) : null;
    await this.record({
      userId: link.ownerId,
      kind: 'share_link_used',
      subjectType: 'share_link_use',
      subjectId: `${link.id}:${link.uses}`,
      aboutId: readerId,
      payload: {
        link_id: link.id,
        label: link.label,
        uses: link.uses,
        max_uses: link.maxUses,
        ...(reader ? { reader } : {}),
      },
    });
  }

  /**
   * Central changed this server's settings: every admin is told, so a change
   * nobody made on the portal, signed with central's key by someone else, is
   * seen at once (D149). `changes` holds only what changed, in central's words.
   */
  async settingsChanged(
    adminIds: Id<'user'>[],
    changes: { accepts_external?: boolean; signup_approval?: 'auto' | 'manual' },
  ): Promise<void> {
    const at = this.now();
    for (const userId of adminIds)
      await this.record({
        userId,
        kind: 'server_settings_changed',
        subjectType: 'server_settings',
        subjectId: `settings:${at.getTime()}`,
        aboutId: null,
        payload: changes,
      });
    // And by email, so an admin without the phone app hears of it too.
    const mail = this.options.mail();
    const url = this.options.settingsUrl?.();
    if (!mail || !url) return;
    for (const userId of adminIds) {
      const to = await this.options.emailOf(userId);
      if (!to) continue;
      try {
        await mail.send({
          kind: 'settings_changed',
          to,
          // One link per change, so a mail service never takes two changes for one message.
          url: `${url}?changed=${at.getTime()}`,
          acceptsExternal: changes.accepts_external,
          signupApproval: changes.signup_approval,
        });
      } catch (error) {
        this.options.log.warn('settings_email.failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  }

  /** The admin's own notices of changes central made that they haven't dismissed, newest first (D161). */
  async settingsNotices(userId: Id<'user'>): Promise<Notification[]> {
    return this.options.storage.system.notifications.openFor(
      userId,
      ['server_settings_changed'],
      NOTICES,
    );
  }

  /** Dismisses one of them from the web app, clearing it on the phones that showed it; false when it isn't theirs or is gone. */
  async dismissSettingsNotice(userId: Id<'user'>, id: Id<'notification'>): Promise<boolean> {
    const note = await this.options.storage.system.notifications.get(id);
    if (!note || note.userId !== userId || note.kind !== 'server_settings_changed') return false;
    return this.resolve(note);
  }

  /** A read or write was held for a check, passed on, or decided. */
  async execution(id: Id<'execution' | 'action'>): Promise<void> {
    const held = await this.held(id);
    await this.settle(id);
    if (!held) return;
    await this.record({
      userId: held.reviewerId,
      kind: 'review_waiting',
      subjectType: 'execution',
      subjectId: id,
      aboutId: held.holderId,
      payload: {
        requester_id: held.holderId,
        ...(await this.asker(held.holderId)),
        self: held.holderId === held.ownerId,
        // The holder confirming their own assistant's use (Ask me).
        yours: held.holderId === held.reviewerId,
        template: slug(held.template),
        action: held.write,
      },
    });
  }

  /** Who asks, for a notification's payload: their name, and the address and server checked. */
  private async asker(
    id: Id<'user'>,
  ): Promise<{ name: string; address?: string; server?: string }> {
    const asker = await this.options.askerOf?.(id);
    if (!asker) return { name: (await this.options.nameOf(id)) ?? 'Someone' };
    return {
      name: asker.name,
      ...(asker.address ? { address: asker.address } : {}),
      ...(asker.server ? { server: asker.server } : {}),
    };
  }

  /** An account lost its sign-in, signed in again, or went. */
  async connection(id: Id<'connection'>): Promise<void> {
    const { storage } = this.options;
    const connection = await storage.system.connections.get(id);
    const waiting = (
      await storage.system.notifications.waiting(['connection_needs_reauth'], RECHECK)
    ).filter((n) => n.payload.connection_id === id);
    if (!connection || connection.status !== 'reconnect_required') {
      for (const note of waiting) await this.resolve(note);
      return;
    }
    const products = await this.options.productsOf(connection);
    for (const note of waiting)
      if (!products.some((p) => p.id === note.subjectId)) await this.resolve(note);
    for (const product of products) {
      const people = await this.paused(connection, product.kind);
      // Only news while a live permission reads from it.
      if (people === 0) continue;
      await this.record({
        userId: connection.ownerId,
        kind: 'connection_needs_reauth',
        subjectType: 'connection',
        subjectId: product.id,
        aboutId: null,
        payload: { account: product.name, people, connection_id: connection.id },
      });
    }
  }

  /** The owner's phone was asked something; only the install that answers is woken. */
  async ask(ask: DeviceAsk): Promise<void> {
    const connection = await this.options.storage.system.connections.get(ask.connectionId);
    const install = connection?.subject.startsWith('install:')
      ? connection.subject.slice('install:'.length)
      : null;
    if (!install) return;
    await this.record({
      userId: ask.ownerId,
      kind: ask.capability.startsWith('location') ? 'location_request' : 'calendar_request',
      subjectType: 'device_ask',
      subjectId: ask.id,
      aboutId: ask.holderId,
      payload: { install_id: install },
    });
  }

  /**
   * The person's ask to join changed (D230): an ask that ended, was approved
   * or was replaced stops waiting, and a new one is told to their phones,
   * except the one asking, named by the SHA-256 of its session.
   */
  async joinChanged(userId: Id<'user'>, askingSession: string | null = null): Promise<void> {
    const { storage } = this.options;
    for (const note of await storage.system.notifications.openFor(userId, ['device_join'], 10))
      if (!(await this.waits(note))) await this.resolve(note);
    const join = await storage.system.keys.join(userId, this.now());
    if (!join) return;
    await this.record({
      userId,
      kind: 'device_join',
      subjectType: 'device_join',
      subjectId: joinSubject(join)!,
      aboutId: null,
      payload: { name: join.name, device_kind: join.kind, session: askingSession },
    });
  }

  /**
   * The person's agent sign-in ask changed (D231): one that was answered,
   * ended or replaced stops waiting, and a new one is told to their phones.
   */
  async signInChanged(userId: Id<'user'>): Promise<void> {
    const { storage } = this.options;
    for (const note of await storage.system.notifications.openFor(userId, ['agent_sign_in'], 10))
      if (!(await this.waits(note))) await this.resolve(note);
    const ask = await storage.system.keys.signInAsk(userId, this.now());
    if (!ask || ask.answer !== null) return;
    await this.record({
      userId,
      kind: 'agent_sign_in',
      subjectType: 'sign_in_ask',
      subjectId: ask.publicKey,
      aboutId: null,
      payload: { name: ask.clientName },
    });
  }

  /** Re-checks what waits about a subject, resolving what no longer does. */
  async settle(subjectId: string): Promise<void> {
    for (const note of await this.options.storage.system.notifications.open(subjectId))
      if (!(await this.waits(note))) await this.resolve(note);
  }

  /** Re-checks every notification of these kinds that waits. */
  async recheck(kinds: NotificationKind[]): Promise<void> {
    for (const note of await this.options.storage.system.notifications.waiting(kinds, RECHECK))
      if (!(await this.waits(note))) await this.resolve(note);
  }

  // Recording, fan-out and clears.

  private async record(input: NewNotification): Promise<void> {
    const { storage } = this.options;
    const channel = this.options.channel;
    const now = this.now();
    const note = await storage.system.notifications.record(input, now);
    if (note?.kind === 'request_received') await this.email(note);
    // Without push credentials news is only recorded, so sends do not pile up.
    if (!note || !channel || (await this.throttled(note, now))) return;
    const event = EVENTS[note.kind];
    const install = ASKS.includes(note.kind) ? text(note.payload.install_id) : null;
    // The phone that asks to join is not told of its own ask.
    const asking = note.kind === 'device_join' ? text(note.payload.session) : '';
    const devices = (await storage.system.pushDevices.list(note.userId)).filter(
      (device) =>
        // A device whose session has idled out stops receiving notifications.
        now.getTime() - device.lastSeenAt.getTime() < this.options.sessionMs &&
        device.sessionHash !== asking &&
        (install !== null
          ? device.installId === install
          : event.group !== null && device.groups.includes(event.group)),
    );
    await storage.system.pushDeliveries.queue(
      devices.map((device) => ({ notificationId: note.id, deviceId: device.id, action: 'show' })),
      now,
    );
  }

  private async throttled(note: Notification, now: Date): Promise<boolean> {
    if (!THROTTLED.includes(note.kind)) return false;
    const recent = await this.options.storage.system.notifications.recent({
      userId: note.userId,
      kinds: THROTTLED,
      since: new Date(now.getTime() - HOUR_MS),
      aboutId: note.aboutId,
      exceptId: note.id,
    });
    const perAsker = this.options.perAsker?.pushes ?? PER_ASKER.pushes;
    return recent.all >= PER_USER_PER_HOUR || (perAsker > 0 && recent.about >= perAsker);
  }

  /** Marks one stopped waiting, never shows it now, and clears it on each phone that showed it. */
  private async resolve(note: Notification): Promise<boolean> {
    const { storage } = this.options;
    const now = this.now();
    if (!(await storage.system.notifications.resolve(note.id, now))) return false;
    await storage.system.pushDeliveries.drop(note.id, 'resolved', now);
    // An ask was never shown, so there is nothing to clear.
    if (ASKS.includes(note.kind)) return true;
    const shown = await storage.system.pushDeliveries.shown(note.id);
    await storage.system.pushDeliveries.queue(
      shown.map((deviceId) => ({ notificationId: note.id, deviceId, action: 'clear' })),
      now,
    );
    await storage.system.notifications.cleared(note.id, now);
    return true;
  }

  private async waits(note: Notification): Promise<boolean> {
    const { storage } = this.options;
    const now = this.now();
    switch (note.kind) {
      case 'request_received': {
        // Notifications name what they are about by the IDs written here.
        const permission = await storage.system.permissions.get(idOf('permission', note.subjectId));
        return permission?.status === 'pending' && permission.requestExpiresAt > now;
      }
      case 'review_waiting':
        return (await this.held(idOf('execution', note.subjectId)))?.reviewerId === note.userId;
      case 'connection_needs_reauth': {
        const id = parseId('connection', note.payload.connection_id);
        const connection = id ? await storage.system.connections.get(id) : null;
        if (connection?.status !== 'reconnect_required') return false;
        return (await this.options.productsOf(connection)).some((p) => p.id === note.subjectId);
      }
      case 'device_join':
        return joinSubject(await storage.system.keys.join(note.userId, now)) === note.subjectId;
      case 'agent_sign_in': {
        const ask = await storage.system.keys.signInAsk(note.userId, now);
        return ask?.answer === null && ask.publicKey === note.subjectId;
      }
      case 'question_received': {
        const question = await storage.system.questions.get(idOf('question', note.subjectId));
        return !!question && questionStatus(question, now) === 'pending';
      }
      case 'location_request':
      case 'calendar_request': {
        const ask = await storage.system.deviceAsks.get(idOf('deviceAsk', note.subjectId), now);
        return (
          !!ask && ask.answer === null && now.getTime() - note.createdAt.getTime() < ASK_STALE_MS
        );
      }
      default:
        return false;
    }
  }

  // Email.

  /** Emails up to `limit` new requests not emailed yet, such as one whose send failed. */
  async emails(limit: number): Promise<number> {
    if (!this.options.mail()) return 0;
    const since = new Date(this.now().getTime() - EMAIL_FRESH_MS);
    let sent = 0;
    for (const note of await this.options.storage.system.notifications.emailsDue(
      ['request_received'],
      since,
      limit,
    ))
      if (await this.email(note)) sent++;
    return sent;
  }

  /**
   * Emails the owner a new request: who asks and
   * what kind of access only, never their assistant's words. Passed over for
   * the owner's own assistant, someone with no address, or past five an hour
   * about one person (`perAsker`); a failed send is tried again for an hour.
   */
  private async email(note: Notification): Promise<boolean> {
    const { storage } = this.options;
    const mail = this.options.mail();
    const now = this.now();
    // Marked first, so a concurrent pass does not send it too.
    if (!mail || !(await storage.system.notifications.emailed(note.id, now))) return false;
    if (note.payload.self) return false;
    const to = await this.options.emailOf(note.userId);
    if (!to) return false;
    const perAsker = this.options.perAsker?.emails ?? PER_ASKER.emails;
    if (note.aboutId && perAsker > 0) {
      const recent = await storage.system.notifications.emailedSince({
        userId: note.userId,
        kinds: ['request_received'],
        since: new Date(now.getTime() - HOUR_MS),
        aboutId: note.aboutId,
      });
      // The count includes this one.
      if (recent > perAsker) return false;
    }
    const signedIn = (await this.options.signsIn?.(note.userId)) ?? true;
    const asks = wording(text(note.payload.template)).asks ?? 'access your data';
    const url = () => Promise.resolve(this.options.requestUrl(note.subjectId, note.userId));
    // A guest gets their own email, or none when their address asked not to (D129).
    const guest =
      !signedIn && this.options.guestMail
        ? await this.options.guestMail({
            to,
            userId: note.userId,
            subjectId: note.subjectId,
            asks,
            url,
          })
        : undefined;
    if (guest === null) return false;
    // The deployment's limiter may hold it back too (D82); the request still
    // waits in the app.
    if (this.options.shouldThrottle) {
      const held = await throttled(this.options.shouldThrottle, {
        kind: 'email',
        userId: note.userId,
        signedIn,
        aboutId: note.aboutId ?? null,
        server: (note.aboutId && (await this.options.serverOf?.(note.aboutId))) || null,
      });
      if (held !== null) return false;
    }
    try {
      await mail.send(
        guest ?? {
          kind: 'request',
          to,
          url: await url(),
          requestedBy: text(note.payload.name) || 'Someone',
          asks: `wants to ${asks}`,
          ...(text(note.payload.address) && !note.payload.self
            ? { askerAddress: text(note.payload.address) }
            : {}),
          ...(text(note.payload.server) ? { askerServer: text(note.payload.server) } : {}),
        },
      );
      this.emailTries.delete(note.id);
      return true;
    } catch (error) {
      await storage.system.notifications.unemailed(note.id);
      // Again after 5, 10 and 20 seconds, as a push; then at the next job.
      const tries = (this.emailTries.get(note.id) ?? 0) + 1;
      if (tries > 3) this.emailTries.delete(note.id);
      else {
        this.emailTries.set(note.id, tries);
        this.retrySoon(new Date(now.getTime() + 5_000 * 2 ** (tries - 1)));
      }
      // Never the address or the text; the kind of failure says enough.
      this.options.log.warn('request_email.failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
  }

  // Sending.

  /** Tries up to `limit` due sends; returns how many went. */
  async drain(limit: number): Promise<number> {
    const { storage } = this.options;
    if (!this.options.channel) return 0;
    const now = this.now();
    const due = await storage.system.pushDeliveries.claim(
      now,
      new Date(now.getTime() + LEASE_MS),
      limit,
    );
    let sent = 0;
    for (const delivery of due) if (await this.deliver(delivery)) sent++;
    return sent;
  }

  private async deliver(delivery: PushDelivery): Promise<boolean> {
    const { storage } = this.options;
    const channel = this.options.channel;
    const now = this.now();
    const note = await storage.system.notifications.get(delivery.notificationId);
    const device = note
      ? (await storage.system.pushDevices.list(note.userId)).find((d) => d.id === delivery.deviceId)
      : undefined;
    const stale = note && ASKS.includes(note.kind) ? ASK_STALE_MS : STALE_MS;
    const done =
      !note || !device
        ? 'device_disabled'
        : delivery.action === 'show' && note.resolvedAt
          ? 'resolved'
          : now.getTime() - note.createdAt.getTime() > stale
            ? 'stale'
            : null;
    if (done || !note || !device || !channel) {
      await storage.system.pushDeliveries.finish(delivery.id, done ?? 'no_channel', now);
      return false;
    }
    let sealed: Uint8Array<ArrayBuffer>;
    try {
      const plain = await this.plaintext(note, delivery.action);
      sealed = await sealPush(plain, device.publicKey, device.authSecret);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      await storage.system.pushDeliveries.finish(delivery.id, 'bad_device_key', now);
      await storage.system.pushDevices.remove(device.userId, device.id);
      return false;
    }
    const result = await this.send(
      channel,
      device,
      delivery,
      note,
      sealed,
      new Date(now.getTime() + stale),
    );
    const after = this.now();
    const outcome = `${result.status}:${result.code ?? '-'}:${result.reason ?? '-'}`;
    if (result.status === 'retry' && delivery.attempts < MAX_ATTEMPTS) {
      const wait = retryMs(delivery.attempts);
      const due = new Date(after.getTime() + wait);
      await storage.system.pushDeliveries.retry(delivery.id, due, outcome);
      this.retrySoon(due);
    } else {
      await storage.system.pushDeliveries.finish(
        delivery.id,
        result.status === 'retry'
          ? `gave_up:${result.code ?? '-'}:${result.reason ?? '-'}`
          : outcome,
        after,
      );
      if (result.status === 'retry') this.options.gaveUp?.();
      // The provider no longer knows this install; the app registers again on its next launch.
      if (result.status === 'invalid_device')
        await storage.system.pushDevices.remove(device.userId, device.id);
    }
    // A send that did not arrive, with its counts only: never tokens, keys or text.
    if (result.status !== 'delivered')
      this.options.log.warn('push_delivery.failed', {
        outcome: result.status,
        action: delivery.action,
        status: result.code ?? 'none',
        reason: result.reason ?? 'none',
        attempt: delivery.attempts,
      });
    return result.status === 'delivered';
  }

  private async send(
    channel: PushChannel,
    device: PushDevice,
    delivery: PushDelivery,
    note: Notification,
    sealed: Uint8Array<ArrayBuffer>,
    expiresAt: Date,
  ): Promise<PushResult> {
    try {
      return await channel.send(
        {
          platform: device.platform,
          appId: device.appId,
          environment: device.environment,
          token: device.token,
        },
        {
          id: delivery.id,
          action: delivery.action,
          sealed,
          collapseId: note.id,
          level: EVENTS[note.kind].level,
          fallback: fallbackText(this.options.brandName),
          expiresAt,
        },
      );
    } catch {
      // A channel that throws is as one that cannot be reached: worth another try.
      return { status: 'retry', code: null, reason: 'push_unreachable' };
    }
  }

  /** The JSON the phone decrypts: identifiers and display text only. */
  async plaintext(note: Notification, action: 'show' | 'clear'): Promise<Uint8Array> {
    const badge = await this.options.storage.system.notifications.badge(note.userId, this.now());
    let body: Record<string, unknown>;
    if (action === 'clear') body = { v: 1, clear: [note.id], badge };
    else if (ASKS.includes(note.kind))
      // Just the ask: the phone reads and answers it over the API.
      body = { v: 1, id: note.id, kind: EVENTS[note.kind].show, ask: note.subjectId };
    else
      body = {
        v: 1,
        id: note.id,
        kind: EVENTS[note.kind].show,
        body: pushText(note.kind, note.payload),
        thread:
          note.payload.requester_id ??
          note.payload.owner_id ??
          (note.kind === 'share_link_used'
            ? `share_link:${text(note.payload.link_id)}`
            : note.kind === 'device_join' || note.kind === 'agent_sign_in'
              ? 'keys'
              : 'accounts'),
        target: { type: TARGETS[note.kind], id: note.subjectId },
        badge,
      };
    // The server it came from, so an app signed in to several answers the right one.
    body.tenant = this.options.tenant;
    return new TextEncoder().encode(JSON.stringify(body));
  }

  // Reading subjects.

  private template(permission: Permission): string {
    return this.options.templateOf(permission.capability, permission.terms.inputs);
  }

  /** A read or write that waits for its reviewer, or null. */
  private async held(id: Id<'execution' | 'action'>): Promise<{
    ownerId: Id<'user'>;
    holderId: Id<'user'>;
    reviewerId: Id<'user'>;
    template: string;
    write: boolean;
  } | null> {
    const { storage } = this.options;
    const now = this.now();
    // The one ID, looked up as each kind it can be.
    const write: Action | null = await storage.system.actions.get(id as Id<'action'>);
    if (write) {
      if (actionStatus(write, now) !== 'pending_review') return null;
      // A write on the person's own data that they do not check first (Allowed,
      // or Auto that approved it) runs as soon as it is held: it never waits
      // for anyone, though it is held for a moment before it is sent.
      if (write.ownerId === write.holderId && !write.holderCheck) return null;
      const permission = await storage.system.permissions.get(write.permissionId);
      // A first write waits with its request, which is the news.
      if (permission?.status === 'pending') return null;
      return {
        ownerId: write.ownerId,
        holderId: write.holderId,
        reviewerId: write.holderCheck ? write.holderId : write.ownerId,
        template: permission ? this.template(permission) : `${write.capability}@1`,
        write: true,
      };
    }
    const read: Execution | null = await storage.system.executions.get(id as Id<'execution'>);
    if (!read || read.review !== 'pending' || read.expiresAt <= now) return null;
    return {
      ownerId: read.ownerId,
      holderId: read.holderId,
      reviewerId: read.reviewerId,
      template: this.options.templateOf(
        read.capability,
        read.kept?.input as Record<string, unknown>,
      ),
      write: false,
    };
  }

  /** How many people's live permissions read from this kind of data on the connection. */
  private async paused(connection: Connection, kind: string): Promise<number> {
    const now = this.now();
    const live = (
      await this.options.storage.system.permissions.list({ ownerId: connection.ownerId })
    ).filter(
      (p) =>
        p.status === 'approved' &&
        (p.validUntil === null || p.validUntil > now) &&
        p.connectionIds.includes(connection.id) &&
        this.options.kindOf(p.capability) === kind,
    );
    return new Set(live.map((p) => p.holderId)).size;
  }
}

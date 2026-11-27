/**
 * The people on the server (their accounts, sign-ins and the assistants they
 * let in), invites, usernames held for deleted people, and people's names for
 * each other.
 */
import type { Id } from './ids.ts';

export type Role = 'admin' | 'member';

/**
 * A person's account, as Better Auth's `user` table keeps it (D118). Better
 * Auth writes it at sign-in; the server reads it, and changes a role or
 * removes an account, through `AccountStore`.
 */
export interface AccountRecord {
  id: Id<'user'>;
  /** Lowercase. */
  email: string;
  name: string;
  role: Role;
  /** How other people name this person besides their email address; null until one is given. */
  username: string | null;
  /** Chosen by the person, so it cannot change any more. */
  usernameConfirmed: boolean;
  image: string | null;
  emailVerified: boolean;
  publicProfile: boolean;
  /**
   * Their own assistants' requests wait for their approval, as other
   * people's do, rather than being approved at once (D150).
   */
  requireOwnAgentApproval: boolean;
  locale: string;
  timezone: string;
  /**
   * Added by the server for an address someone's assistant asked, not by
   * signing up or an invite (D124); stays true after they sign in.
   */
  guest: boolean;
  /**
   * Waiting for the owner's approval on central's portal, or declined there
   * (D146); null for someone who may sign in.
   */
  approval: Approval | null;
  /** Two-step sign-in is on: an authenticator app's code after a password or email (D192). */
  twoStep: boolean;
  createdAt: Date;
}

/** Where a person stands with the owner's approval of new people (D146). */
export type Approval = 'pending' | 'declined';

/** An assistant (OAuth client) a person let in, as the OAuth server's consent keeps it. */
export interface Consent {
  id: string;
  userId: Id<'user'>;
  clientId: string;
  createdAt: Date;
}

/**
 * What a registered OAuth client said about itself, as much as tells one
 * agent from another across its registrations (D239).
 */
export interface RegisteredClient {
  clientId: string;
  /** `client_name`. */
  name: string | null;
  /** `software_id`, when it gave one. */
  softwareId: string | null;
  redirectUris: string[];
}

/**
 * The accounts and what Better Auth keeps beside them, over the same tables,
 * so nothing outside `@embassys/auth` names its models (D118).
 */
export interface AccountStore {
  find(id: Id<'user'>): Promise<AccountRecord | null>;
  /** The account with this email address, in any case. */
  byEmail(email: string): Promise<AccountRecord | null>;
  /** The account with exactly this username. */
  byUsername(username: string): Promise<AccountRecord | null>;
  /** Every account, oldest first, stand-ins too. */
  list(): Promise<AccountRecord[]>;
  countAdmins(): Promise<number>;
  /** False when there is no such account. */
  setRole(id: Id<'user'>, role: Role): Promise<boolean>;
  /** Sets where a person stands with the owner's approval; null lets them in. */
  setApproval(id: Id<'user'>, approval: Approval | null): Promise<boolean>;
  /**
   * Deletes the account; its sessions, sign-ins and everything the person
   * owned go with it (`Storage`'s cascade). False when there was none.
   */
  delete(id: Id<'user'>): Promise<boolean>;
  /**
   * Guests nobody needs any more (D129), oldest first, at most `limit`: added
   * before `before`, with no password, provider sign-in or passkey, no connected
   * account, no permission they gave or hold that is approved and not ended,
   * and no request to them that was still open at `before` (waiting, or
   * answered, withdrawn or lapsed since).
   */
  staleGuests(before: Date, limit: number): Promise<Id<'user'>[]>;
  /**
   * Accounts someone signed up for with a password and never confirmed the
   * address of (D191), oldest first, at most `limit`: added before `before`
   * with `emailVerified` false. Every account the server makes is confirmed.
   */
  unconfirmed(before: Date, limit: number): Promise<Id<'user'>[]>;
  /**
   * Stand-ins for people on other servers (addresses at `domain`) that never
   * asked anything here (D133), oldest first, at most `limit`: added before
   * `before`, with no permission they hold or gave, in any state.
   */
  idleStandIns(domain: string, before: Date, limit: number): Promise<Id<'user'>[]>;
  /** The account that signs in with this provider as this subject. */
  signedInBy(providerId: string, accountId: string): Promise<Id<'user'> | null>;
  /** Forgets every account's sign-in with this provider; how many. */
  forgetSignIns(providerId: string): Promise<number>;
  /** The assistants a person let in, newest first. */
  consents(userId: Id<'user'>): Promise<Consent[]>;
  consent(userId: Id<'user'>, clientId: string): Promise<Consent | null>;
  /** Records that the person let this registered client in at `at`, with no scopes yet. */
  addConsent(userId: Id<'user'>, clientId: string, at: Date): Promise<Consent>;
  /** A registered client's name, as it registered. */
  clientName(clientId: string): Promise<string | null>;
  /** Where a registered client is sent back after sign-in, as it registered; null for no such client. */
  clientRedirects(clientId: string): Promise<string[] | null>;
  /** These registered clients, as they registered, in no order; one not registered is left out. */
  clients(clientIds: string[]): Promise<RegisteredClient[]>;
}

/** An invitation to create an account. Only a hash of the link's token is stored. */
export interface Invite {
  id: Id<'invite'>;
  /** Lowercase. */
  email: string;
  role: Role;
  tokenHash: string;
  /** The user who sent it; null once they are deleted. */
  invitedBy: Id<'user'> | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface NewInvite {
  email: string;
  role: Role;
  tokenHash: string;
  invitedBy: Id<'user'> | null;
  expiresAt: Date;
}

export interface InviteStore {
  /**
   * Stores the invite, replacing a pending one for the same address (a new
   * link), first deleting invites that expired before `now`.
   */
  add(invite: NewInvite, now: Date): Promise<Invite>;
  /** Invites that have not expired at `now`, oldest first. */
  list(now: Date): Promise<Invite[]>;
  /** The unexpired invite with this token hash, left in place. */
  find(tokenHash: string, now: Date): Promise<Invite | null>;
  /** Deletes and returns the unexpired invite with this token hash, so each link works once. */
  take(tokenHash: string, now: Date): Promise<Invite | null>;
  /** Deletes an invite; false when there was none. */
  remove(id: Id<'invite'>): Promise<boolean>;
}

/**
 * Usernames nobody may take for a while, such as a deleted person's, so
 * nobody can pose as them to the people who used to ask them.
 */
export interface ReservedUsernameStore {
  /** Keeps `username` from being taken until `until`; a later time already kept stays. */
  reserve(username: string, until: Date): Promise<void>;
  /** True while `username` is reserved. */
  isReserved(username: string): Promise<boolean>;
}

/** A person's private name for someone they share with. */
export interface Nickname {
  targetId: Id<'user'>;
  nickname: string;
}

export interface NicknameStore {
  /** The names `userId` gave people. */
  list(userId: Id<'user'>): Promise<Nickname[]>;
  /** Names `targetId` for `userId`, or with null forgets the name. */
  set(userId: Id<'user'>, targetId: Id<'user'>, nickname: string | null): Promise<void>;
  /** Who `userId` calls `nickname`, in any case. */
  find(userId: Id<'user'>, nickname: string): Promise<Id<'user'>[]>;
}

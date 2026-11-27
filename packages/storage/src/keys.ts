/**
 * The keys that lock a person's connected accounts (D198, D200): the public
 * halves of their root's vouch and lock keys, their devices, and each locked
 * account's key, locked to the root (Row K) and to the agent keys that may
 * use it (Row B). A device is one of their passkeys, or a key an app keeps
 * on the phone (D223), with an encryption key: the root locked to that key
 * (Row D) is kept here too. Every locked value is
 * sealed by the vault on the outside and read apart from the rows that name it.
 */
import type { Id } from './ids.ts';

/** A person's root, as the server knows it: only the public halves of its keys. */
export interface RootKey {
  userId: Id<'user'>;
  /** Ed25519, base64url: verifies that a device is theirs. */
  vouchPublicKey: string;
  /** X25519, base64url: what their account keys are locked to (Row K); null for a root set before D200. */
  lockPublicKey: string | null;
  /** Since when their accounts are locked; null while they are not. */
  lockedAt: Date | null;
  createdAt: Date;
}

/**
 * A copy of an account's key locked to an agent key (Row B, sealed by the
 * vault), for the owner's own agents (`permissionId` null) or under one permission.
 */
export interface AccountCopy {
  connectionId: Id<'connection'>;
  agentKeyId: Id<'agentKey'>;
  permissionId: Id<'permission'> | null;
  sealed: string;
}

/**
 * Account keys a person's device handed to an assistant they are letting in
 * (D201), kept until the assistant exchanges its authorization code: named
 * by a hash of the code and locked with a key derived from it, so they open
 * only with the code the assistant holds.
 */
export interface AccountHandoff {
  /** SHA-256 of the authorization code, base64url. */
  codeHash: string;
  userId: Id<'user'>;
  clientId: string;
  /** The account keys, locked with the code's key and sealed by the vault. */
  sealed: string;
  expiresAt: Date;
}

/** One account locked at once: its key's copies and its tokens, locked with that key. */
export interface AccountLock {
  connectionId: Id<'connection'>;
  /** Row K, sealed by the vault. */
  accountKey: string;
  copies: Omit<AccountCopy, 'connectionId'>[];
  /** The tokens as they are stored from now on; a null refresh token clears it. */
  tokens: { accessToken: string; refreshToken: string | null };
}

/** A locked account's key locked to the root of the person a permission is for (Row H, D202). */
export interface HeldKey {
  permissionId: Id<'permission'>;
  connectionId: Id<'connection'>;
  holderId: Id<'user'>;
  /** Sealed by the vault. */
  sealed: string;
}

/** A device's signed approval of a permission over locked accounts (D202). */
export interface ApprovalSignature {
  permissionId: Id<'permission'>;
  /** What was signed (`approvalStatement`). */
  statement: string;
  /** The root's vouch key's Ed25519 signature over it, base64url. */
  signature: string;
  signedAt: Date;
}

/**
 * What a device is: one of the person's passkeys (a browser), or a key an
 * app made and keeps in the phone's secure storage, which is no passkey (D223).
 */
export type DeviceKind = 'passkey' | 'app';

/** One of a person's devices. */
export interface DeviceKey {
  id: Id<'deviceKey'>;
  userId: Id<'user'>;
  kind: DeviceKind;
  /** The WebAuthn credential ID of its passkey, or the ID an app gave its key. */
  credentialId: string;
  name: string;
  /** X25519, base64url: what the root is locked to for it. */
  publicKey: string;
  /** The root's vouch key's signature over the device (`deviceStatement`). */
  vouch: string;
  createdAt: Date;
  /** When it last opened its copy of the root. */
  usedAt: Date;
}

/**
 * A browser or phone asking to become one of the person's devices (D206):
 * one of their passkeys and its encryption public key, until a device they
 * already have approves it or ten minutes pass. A person has at most one.
 */
export interface DeviceJoin {
  userId: Id<'user'>;
  kind: DeviceKind;
  credentialId: string;
  name: string;
  /** X25519, base64url: what the approving device locks the root to. */
  publicKey: string;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * An agent's sign-in asking the person's phone to unlock their accounts for
 * it (D231): the browser showing the consent page made a one-time X25519
 * key, and a device of theirs answers with the account keys it opened,
 * locked to that key. One per person, for five minutes.
 */
export interface SignInAsk {
  userId: Id<'user'>;
  /** The agent signing in, as the consent page names it. */
  clientName: string;
  /** The browser's one-time key, base64url: what the answer is locked to. */
  publicKey: string;
  /** The account keys locked to `publicKey`; null until a device answers. */
  answer: string | null;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * A person's new root, with everything the old one locked locked again to
 * it by a device of theirs (D207): each device's copy of the new secret,
 * each locked account's key (Row K) and the account keys others gave them
 * (Row H), all sealed by the vault.
 */
export interface RootRotation {
  root: { vouchPublicKey: string; lockPublicKey: string };
  devices: { id: Id<'deviceKey'>; vouch: string; rootCopy: string }[];
  accountKeys: { connectionId: Id<'connection'>; sealed: string }[];
  /** Replaces every Row H the person holds. */
  held: HeldKey[];
}

export interface NewDeviceKey {
  userId: Id<'user'>;
  kind: DeviceKind;
  credentialId: string;
  name: string;
  publicKey: string;
  vouch: string;
  /** Row D, sealed by the vault. */
  rootCopy: string;
}

export interface KeyStore {
  root(userId: Id<'user'>): Promise<RootKey | null>;
  /**
   * Sets a person's root, or replaces one that has no device yet. False when
   * they already have a root with a device: a new root replaces it only
   * with every device locked again (rotation, later).
   */
  setRoot(
    userId: Id<'user'>,
    root: { vouchPublicKey: string; lockPublicKey: string },
  ): Promise<boolean>;
  /**
   * Locks the person's accounts from now on, keeping the first time they
   * did; false when they have no root with a lock key.
   */
  setLocked(userId: Id<'user'>, at: Date): Promise<boolean>;
  /** Whether `credentialId` is one of the person's passkeys. */
  hasPasskey(userId: Id<'user'>, credentialId: string): Promise<boolean>;
  /**
   * Adds a device: for a passkey, one of the person's, and it goes with the
   * passkey; for an app, any ID the app gave its key. Null when the passkey
   * is not theirs or the credential is a device of theirs already.
   */
  addDevice(device: NewDeviceKey): Promise<DeviceKey | null>;
  devices(userId: Id<'user'>): Promise<DeviceKey[]>;
  device(id: Id<'deviceKey'>): Promise<DeviceKey | null>;
  /** A device's Row D, sealed by the vault, read on its own. */
  rootCopy(id: Id<'deviceKey'>): Promise<string | null>;
  /** Notes that the device opened its copy of the root. */
  used(id: Id<'deviceKey'>, at: Date): Promise<void>;
  /**
   * Keeps a device's ask to join, replacing the person's earlier one; false
   * when a passkey's credential is not one of theirs. Adding the device ends it.
   */
  setJoin(join: Omit<DeviceJoin, 'createdAt'>): Promise<boolean>;
  /** The person's ask to join, unless it expired before `now`. */
  join(userId: Id<'user'>, now: Date): Promise<DeviceJoin | null>;
  /** Ends the person's ask to join. */
  removeJoin(userId: Id<'user'>): Promise<void>;
  /** Keeps an agent's sign-in ask, replacing the person's earlier one (D231). */
  setSignInAsk(ask: Omit<SignInAsk, 'answer' | 'createdAt'>): Promise<void>;
  /** The person's sign-in ask, unless it expired before `now`. */
  signInAsk(userId: Id<'user'>, now: Date): Promise<SignInAsk | null>;
  /**
   * Keeps a device's answer to the ask with this one-time key, only the
   * first: false when that ask is gone, expired, replaced or answered.
   */
  answerSignInAsk(
    userId: Id<'user'>,
    publicKey: string,
    answer: string,
    now: Date,
  ): Promise<boolean>;
  /** Ends the person's sign-in ask. */
  removeSignInAsk(userId: Id<'user'>): Promise<void>;
  /**
   * Replaces the person's root and everything locked to it, in one write
   * (D207), and ends an ask to join; false when they have no root.
   */
  rotateRoot(userId: Id<'user'>, rotation: RootRotation): Promise<boolean>;
  /** Removes one of the person's devices; false when it is not theirs. */
  removeDevice(userId: Id<'user'>, id: Id<'deviceKey'>): Promise<boolean>;
  /**
   * Locks one account in one write: its key (Row K), the copies of it, and
   * its tokens. Any earlier key and copies of the account are replaced.
   */
  lockAccount(lock: AccountLock): Promise<void>;
  /** A locked account's Row K, sealed by the vault; null when it is not locked. */
  accountKey(connectionId: Id<'connection'>): Promise<string | null>;
  /** Every locked account of the owner's, with its Row K, oldest first. */
  accountKeys(ownerId: Id<'user'>): Promise<{ connectionId: Id<'connection'>; sealed: string }[]>;
  /** Adds copies of account keys, replacing one for the same account, agent key and permission. */
  addCopies(copies: AccountCopy[]): Promise<void>;
  /** The copies of one account's key locked to one agent key, own first. */
  copies(connectionId: Id<'connection'>, agentKeyId: Id<'agentKey'>): Promise<AccountCopy[]>;
  /** Keeps a hand-off, first deleting those that expired before `now`. */
  addHandoff(handoff: AccountHandoff, now: Date): Promise<void>;
  /** Deletes and returns the hand-off for this code, so it is taken once; even when expired, the caller checks. */
  takeHandoff(codeHash: string): Promise<AccountHandoff | null>;
  /**
   * Keeps a device's signed approval of a permission with the copies it gave
   * the holder's agents and their root, in one write; a later one for the
   * permission replaces them.
   */
  addApproval(signature: ApprovalSignature, copies: AccountCopy[], held: HeldKey[]): Promise<void>;
  /** The account keys locked to this person's root under permissions they hold, oldest first. */
  heldKeys(holderId: Id<'user'>): Promise<HeldKey[]>;
  /** A permission's signed approval, if a device signed it. */
  approval(permissionId: Id<'permission'>): Promise<ApprovalSignature | null>;
  /**
   * Deletes the copies of account keys a permission gave (Row B) and those
   * locked to its holder's root (Row H), once it ended. Its signed approval
   * stays, as a record of what the device approved.
   */
  forget(permissionId: Id<'permission'>): Promise<void>;
}

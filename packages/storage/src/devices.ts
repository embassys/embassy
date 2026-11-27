/** Phone app installs and questions to an owner's device. */
import type { Id } from './ids.ts';

/** Which notifications an install shows, as the phone apps let a person choose per device. */
export type PushGroup = 'needs_you' | 'updates';

/**
 * A phone app install signed in to one account that receives push
 * notifications. Notification text is sealed to its
 * key (RFC 8291), so only the device can read it.
 */
export interface PushDevice {
  id: Id<'pushDevice'>;
  userId: Id<'user'>;
  platform: 'apns' | 'fcm';
  appId: string;
  environment: 'development' | 'production';
  /** Central's relay handle (the provider's token, sealed by central), or with a deployment's own keys the token itself. */
  token: string;
  /** The device's P-256 public key and auth secret, base64url without padding. */
  publicKey: string;
  authSecret: string;
  groups: PushGroup[];
  locale: string | null;
  /** SHA-256 of the phone session that registered it, so signing out removes it. */
  sessionHash: string;
  /** The app's install ID, naming the phone as a location device. */
  installId: string | null;
  lastSeenAt: Date;
  createdAt: Date;
}

export type PushDeviceInput = Omit<PushDevice, 'id' | 'lastSeenAt' | 'createdAt'>;

export interface PushDeviceStore {
  /**
   * Registers or refreshes an install by its platform and token at `at`. An
   * install another account had is forgotten there first, so it starts anew.
   */
  save(device: PushDeviceInput, at: Date): Promise<PushDevice>;
  list(userId: Id<'user'>): Promise<PushDevice[]>;
  /** Removes one of `userId`'s devices: the one removed, or null. */
  remove(userId: Id<'user'>, id: Id<'pushDevice'>): Promise<PushDevice | null>;
  /** Removes the devices a phone session registered, when it signs out. */
  removeSession(sessionHash: string): Promise<PushDevice[]>;
}

/**
 * A question to one of the owner's devices, such as where it is, for one run
 * under a permission (D19). The answer is stored only encrypted to the ask's
 * public key, whose private key goes to the assistant that asked and is never
 * stored here.
 */
export interface DeviceAsk {
  id: Id<'deviceAsk'>;
  ownerId: Id<'user'>;
  /** The device account that answers it. */
  connectionId: Id<'connection'>;
  capability: string;
  /** What the device is asked, such as a calendar read's window; the device is shown it. */
  question: Record<string, unknown>;
  /** The X25519 public key the answer is encrypted to, base64url. */
  publicKey: string;
  /** The answer, encrypted to `publicKey`; null until the device answers. */
  answer: string | null;
  /** Whose assistant asked, and under which permission (null for the owner's own). */
  holderId: Id<'user'>;
  clientId: string;
  permissionId: Id<'permission'> | null;
  createdAt: Date;
  answeredAt: Date | null;
  expiresAt: Date;
}

export type NewDeviceAsk = Omit<DeviceAsk, 'id' | 'answer' | 'createdAt' | 'answeredAt'>;

export interface DeviceAskStore {
  /** Stores a new ask at `now`, first deleting asks that expired. */
  add(ask: NewDeviceAsk, now: Date): Promise<DeviceAsk>;
  /** The ask with this ID while it lasts, or only when `ownerId`'s. */
  get(id: Id<'deviceAsk'>, now: Date, ownerId?: Id<'user'>): Promise<DeviceAsk | null>;
  /** A device's asks it has not answered, newest first, at most `limit`. */
  open(
    key: { ownerId: Id<'user'>; connectionId: Id<'connection'> },
    now: Date,
    limit: number,
  ): Promise<DeviceAsk[]>;
  /**
   * Stores the device's encrypted answer to one of its own asks, only the
   * first: false when the ask is gone, answered or another device's.
   */
  answer(
    key: { id: Id<'deviceAsk'>; ownerId: Id<'user'>; connectionId: Id<'connection'> },
    answer: string,
    now: Date,
  ): Promise<boolean>;
  /**
   * Deletes an ask the device has not answered, so a device that comes late
   * neither reads it nor answers it: false when it was answered or is gone.
   */
  withdraw(id: Id<'deviceAsk'>): Promise<boolean>;
  /** Deletes the asks made under a permission, when it ends. */
  removePermission(permissionId: Id<'permission'>): Promise<number>;
}

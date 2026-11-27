/**
 * A person's root and devices on the server (D198). The server never sees
 * the root or the secret: it keeps the public halves of the root's vouch and
 * lock keys (D200), and for each device its passkey, its encryption public
 * key, the root's vouch for it and the copy of the secret the device locked
 * to its own key (Row D), sealed by the vault on the outside. It checks that each device is one of
 * the person's own passkeys, or an app's key (D223), and that their root vouched for it.
 */
import { deviceStatement, vouched } from '@embassys/keys';
import type { DeviceJoin, DeviceKey, DeviceKind, Id, KeyStore, RootKey } from '@embassys/storage';
import * as z from 'zod';
import { SEALED } from './sealed.ts';
import type { Box, Vault } from './vault.ts';

/** A device as its owner sends it: what its root vouched for, and its copy of the secret. */
export interface DeviceInput {
  /** A browser's passkey, or a key an app keeps in the phone's secure storage (D223). */
  kind: DeviceKind;
  /** The passkey's credential ID, or the ID the app gave its key. */
  credentialId: string;
  name: string;
  publicKey: string;
  vouch: string;
  /** Row D, as the device locked it. */
  rootCopy: string;
}

/** A root's public halves, as the device that sets it up sends them (D200). */
export interface RootInput {
  vouchPublicKey: string;
  lockPublicKey: string;
}

/** Why a device or root was refused. */
export type KeyChainRefusal =
  | 'root_exists'
  | 'root_missing'
  | 'vouch_invalid'
  | 'passkey_not_found'
  | 'device_exists'
  | 'keys_changed'
  | 'not_found';

export class KeyChainError extends Error {
  readonly reason: KeyChainRefusal;

  constructor(reason: KeyChainRefusal, message: string) {
    super(message);
    this.name = 'KeyChainError';
    this.reason = reason;
  }
}

export interface KeyChainView {
  root: RootKey | null;
  devices: DeviceKey[];
  /** A passkey asking to join, until a device approves it (D206). */
  join: DeviceJoin | null;
}

/** How long a device's ask to join waits for a device to approve it (D206). */
const JOIN_MINUTES = 10;

export interface KeyChainOptions {
  store: KeyStore;
  vault: Vault;
  now?: () => Date;
}

export class KeyChain {
  private readonly options: KeyChainOptions;
  private readonly box: Box<string, { userId: string; credentialId: string }>;

  constructor(options: KeyChainOptions) {
    this.options = options;
    this.box = options.vault.box(SEALED.rootCopy, z.string().min(1));
  }

  async view(userId: Id<'user'>): Promise<KeyChainView> {
    const { store } = this.options;
    const [root, devices, join] = await Promise.all([
      store.root(userId),
      store.devices(userId),
      store.join(userId, this.now()),
    ]);
    return { root, devices, join };
  }

  /**
   * A person's first device sets their root: `root_exists` when they already
   * have one with a device, `vouch_invalid` when the root did not vouch for it.
   */
  async setUp(userId: Id<'user'>, root: RootInput, device: DeviceInput) {
    const { store } = this.options;
    await this.checkPasskey(userId, device);
    if (!(await vouched(root.vouchPublicKey, statementOf(userId, device), device.vouch)))
      throw new KeyChainError('vouch_invalid', 'this secret did not vouch for this device');
    if (!(await store.setRoot(userId, root)))
      throw new KeyChainError('root_exists', 'you already have a secret; add this device with it');
    return this.add(userId, device);
  }

  /** Adds a device the person's root vouched for (`root_missing`, `vouch_invalid`). */
  async addDevice(userId: Id<'user'>, device: DeviceInput) {
    const root = await this.options.store.root(userId);
    if (!root) throw new KeyChainError('root_missing', 'set up your secret first');
    await this.checkPasskey(userId, device);
    if (!(await vouched(root.vouchPublicKey, statementOf(userId, device), device.vouch)))
      throw new KeyChainError('vouch_invalid', 'this secret did not vouch for this device');
    return this.add(userId, device);
  }

  /**
   * A passkey of the person's asks to become a device (D206), replacing an
   * earlier ask: a device they already have approves it by adding it, with
   * the root's vouch and its copy of the secret locked to `publicKey`.
   */
  async askToJoin(
    userId: Id<'user'>,
    join: { kind: DeviceKind; credentialId: string; name: string; publicKey: string },
  ): Promise<DeviceJoin> {
    const { store } = this.options;
    if (!(await store.root(userId)))
      throw new KeyChainError('root_missing', 'set up your secret first');
    const devices = await store.devices(userId);
    if (devices.some((d) => d.credentialId === join.credentialId))
      throw new KeyChainError('device_exists', 'this is already one of your devices');
    const expiresAt = new Date(this.now().getTime() + JOIN_MINUTES * 60_000);
    if (!(await store.setJoin({ ...join, userId, expiresAt })))
      throw new KeyChainError('passkey_not_found', 'add this passkey to your account first');
    return (await store.join(userId, this.now()))!;
  }

  /** Ends the person's ask to join, declined on a device or cancelled on the one asking. */
  async cancelJoin(userId: Id<'user'>): Promise<void> {
    await this.options.store.removeJoin(userId);
  }

  /** A device's copy of the secret (Row D), for its owner; `not_found` for anyone else's. */
  async rootCopy(userId: Id<'user'>, id: Id<'deviceKey'>): Promise<string> {
    const { store } = this.options;
    const device = await store.device(id);
    const sealed = device?.userId === userId ? await store.rootCopy(id) : null;
    if (!device || !sealed) throw new KeyChainError('not_found', 'no device of yours has that ID');
    const copy = await this.box.open(sealed, device);
    await store.used(id, this.now());
    return copy;
  }

  async removeDevice(userId: Id<'user'>, id: Id<'deviceKey'>): Promise<void> {
    if (!(await this.options.store.removeDevice(userId, id)))
      throw new KeyChainError('not_found', 'no device of yours has that ID');
  }

  /** A browser's device must be one of the person's passkeys; an app's key is no passkey (D223). */
  private async checkPasskey(userId: Id<'user'>, device: DeviceInput) {
    if (device.kind !== 'passkey') return;
    if (!(await this.options.store.hasPasskey(userId, device.credentialId)))
      throw new KeyChainError('passkey_not_found', 'add this passkey to your account first');
  }

  private async add(userId: Id<'user'>, device: DeviceInput): Promise<DeviceKey> {
    const rootCopy = await this.box.seal(device.rootCopy, {
      userId,
      credentialId: device.credentialId,
    });
    const added = await this.options.store.addDevice({ ...device, userId, rootCopy });
    if (!added) throw new KeyChainError('device_exists', 'this is already one of your devices');
    return added;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

function statementOf(userId: Id<'user'>, device: DeviceInput): string {
  return deviceStatement({
    userId,
    credentialId: device.credentialId,
    publicKey: device.publicKey,
  });
}

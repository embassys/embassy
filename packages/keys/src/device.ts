/**
 * A device's keys (D198). Its passkey signs; its encryption key pair opens
 * its copy of the root (Row D). On the web the pair comes from the passkey's
 * PRF output for `PRF_INPUT`, so the browser stores nothing; an app may keep
 * a pair in its secure hardware instead and give only the public half.
 */
import { encoder, hkdf } from './bytes.ts';
import { x25519FromBytes, type X25519Pair } from './x25519.ts';

/** What a device asks its passkey's PRF to evaluate (WebAuthn `prf.eval.first`). */
export const PRF_INPUT = encoder.encode('embassy device key v1');

/** The device's encryption key pair from its passkey's 32-byte PRF output. */
export async function deviceKeyFromPrf(prfOutput: Uint8Array): Promise<X25519Pair> {
  return x25519FromBytes(await hkdf(prfOutput, PRF_INPUT, 'embassy device key'));
}

/** What the root's vouch key signs to say a device is the person's. */
export function deviceStatement(device: {
  userId: string;
  credentialId: string;
  publicKey: string;
}): string {
  return `embassy device v1\n${device.userId}\n${device.credentialId}\n${device.publicKey}`;
}

/**
 * What the old root's vouch key signs when a device replaces the person's
 * root (D207): the person and the new root's public keys, so only someone
 * who holds the old root can replace it.
 */
export function rotationStatement(rotation: {
  userId: string;
  vouchPublicKey: string;
  lockPublicKey: string;
}): string {
  return `embassy rotate v1\n${rotation.userId}\n${rotation.vouchPublicKey}\n${rotation.lockPublicKey}`;
}

/**
 * The six digits a device asking to join shows (D206), which the person
 * types on a device they already have before it locks the root to the new
 * one: the first 32 bits of SHA-256 of `embassy join v1`, the person, the
 * passkey's credential ID and the device's public key, as a number below a
 * million. A device that is not the one in front of them shows other digits.
 */
export async function joinCode(device: {
  userId: string;
  credentialId: string;
  publicKey: string;
}): Promise<string> {
  const text = `embassy join v1\n${device.userId}\n${device.credentialId}\n${device.publicKey}`;
  const digest = new DataView(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return String(digest.getUint32(0) % 1_000_000).padStart(6, '0');
}

/**
 * The two digits an agent's sign-in shows while it asks a phone to unlock the
 * person's accounts for it (D231), from the person and the browser's one-time
 * key: the phone works them out too and takes the approval only when the
 * person types the same, so a sign-in they did not start can't be approved
 * by a tap.
 */
export async function signInCode(ask: { userId: string; publicKey: string }): Promise<string> {
  const text = `embassy sign in v1\n${ask.userId}\n${ask.publicKey}`;
  const digest = new DataView(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return String(digest.getUint32(0) % 100).padStart(2, '0');
}

/**
 * What the root's vouch key signs when a device approves a permission over
 * accounts it locks to the holder's agent keys (D202): the permission, both
 * people, the capability, the accounts and agent keys it gave, each in
 * order, and the holder's root lock key it locked them to, if any.
 */
export function approvalStatement(approval: {
  permissionId: string;
  ownerId: string;
  holderId: string;
  capability: string;
  connectionIds: readonly string[];
  agentKeyIds: readonly string[];
  holderLockKey: string | null;
}): string {
  const sorted = (ids: readonly string[]) => [...new Set(ids)].sort().join(',');
  return [
    'embassy approval v1',
    approval.permissionId,
    approval.ownerId,
    approval.holderId,
    approval.capability,
    sorted(approval.connectionIds),
    sorted(approval.agentKeyIds),
    approval.holderLockKey ?? 'none',
  ].join('\n');
}

/** Where each locked value belongs, as its context: one moved elsewhere does not open. */
export const contexts = {
  /** Row D: the root's secret locked to one device, named by its passkey's credential ID. */
  device: (userId: string, credentialId: string) => `row d\n${userId}\n${credentialId}`,
  /** Row K: one account's key locked to the root. */
  account: (userId: string, connectionId: string) => `row k\n${userId}\n${connectionId}`,
  /**
   * Row B: one account's key locked to one agent key, for the owner's own
   * agents (`permissionId` null) or under one permission.
   */
  agent: (permissionId: string | null, connectionId: string, agentKeyId: string) =>
    `row b\n${permissionId ?? 'own'}\n${connectionId}\n${agentKeyId}`,
  /**
   * Row H: one account's key locked to the root of the person a permission
   * is for, so their devices give it to their agents (D202).
   */
  held: (permissionId: string, connectionId: string, holderId: string) =>
    `row h\n${permissionId}\n${connectionId}\n${holderId}`,
  /**
   * An agent's sign-in (D231): the account keys a phone opened, locked to the
   * signing-in browser's one-time key.
   */
  signIn: (userId: string, publicKey: string) => `sign in\n${userId}\n${publicKey}`,
  /** Row A: one of an account's provider tokens, named by its owner, connector and the provider's account ID. */
  token: (
    account: { ownerId: string; connector: string; subject: string },
    kind: 'access' | 'refresh',
  ) => `row a\n${account.ownerId}\n${account.connector}\n${account.subject}\n${kind}`,
};

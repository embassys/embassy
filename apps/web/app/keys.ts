// This browser as one of the person's devices (D198, D201): a passkey whose
// PRF output gives the device's key, which opens its copy of the person's
// secret (Row D). The secret gives the root, which opens each locked
// account's key (Row K). The server sees none of them; this file and
// `@embassys/keys` are the whole of what the browser does with them.
import {
  approvalStatement,
  b64url,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  fromB64url,
  joinCode,
  lockAccountKey,
  openAccountKey,
  openWith,
  parseSecret,
  PRF_INPUT,
  rootOf,
  rotationStatement,
  sealTo,
  signInCode,
  vouch,
  x25519FromBytes,
  type Root,
  type Secret,
  type X25519Pair,
} from "@embassys/keys";
import { startRegistration } from "@simplewebauthn/browser";
import { authSend } from "../start/signin";
import { api } from "./api";
import { JOIN_KEY } from "./browser-storage";

export { formatSecret, makeSecret, type Secret } from "@embassys/keys";

/** What the server keeps for this person: their root's public halves and their devices. */
export interface KeysView {
  root: { vouch_public_key: string; lock_public_key: string; locked_at: string | null } | null;
  devices: { id: string; name: string; kind: DeviceKind; credential_id: string; public_key: string }[];
  /** A passkey asking to become a device, until one of theirs approves it (D206). */
  join: Join | null;
}

/** A browser's passkey, or a key a phone app keeps (D223). */
export type DeviceKind = "passkey" | "app";

/** A browser or phone asking to join (D206). */
export interface Join {
  name: string;
  kind: DeviceKind;
  credential_id: string;
  public_key: string;
  expires_at: string;
}

export const keysView = () => api<KeysView>("/v1/keys");

/** A failure the page explains in its own words. */
export class DeviceError extends Error {
  readonly reason: "no_prf" | "not_a_device" | "wrong_secret" | "wrong_code";
  constructor(reason: DeviceError["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The person's passkeys on this server, as Better Auth lists them. */
async function passkeys(): Promise<{ credentialID: string }[]> {
  const response = await fetch("/api/auth/passkey/list-user-passkeys", { credentials: "same-origin" });
  if (!response.ok) throw new Error("Couldn’t load your passkeys. Try again.");
  return (await response.json()) as { credentialID: string }[];
}

/** Adds a passkey on this device, as the account page's Passkeys does. */
async function addPasskey(name: string): Promise<void> {
  const options = await fetch("/api/auth/passkey/generate-register-options", { credentials: "same-origin" });
  if (!options.ok) {
    const data = (await options.json().catch(() => ({}))) as { code?: string; message?: string };
    throw Object.assign(new Error(data.message ?? "Couldn’t add a passkey. Try again."), { code: data.code });
  }
  const response = await startRegistration({ optionsJSON: await options.json() });
  await authSend("/passkey/verify-registration", { response, name });
}

/**
 * One of `credentialIds` on this device, with its device key: asks for the
 * passkey (Face ID, a fingerprint or the device PIN) and its PRF output.
 */
async function devicePasskey(credentialIds: string[]): Promise<{ credentialId: string; key: X25519Pair }> {
  if (credentialIds.length === 0) throw new DeviceError("not_a_device", "No passkey of yours is on this device.");
  const credential = (await navigator.credentials
    .get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: credentialIds.map((id) => ({ type: "public-key" as const, id: fromB64url(id) })),
      userVerification: "required",
      extensions: { prf: { eval: { first: PRF_INPUT } } },
    },
  })
    .catch((failure: Error) => {
      // Cancelled, or none of them is on this device: the browser does not say which.
      if (failure.name !== "NotAllowedError") throw failure;
      throw new DeviceError("not_a_device", "No passkey of yours was used. Use one on this device, or a device you set up before.");
    })) as PublicKeyCredential | null;
  if (!credential) throw new DeviceError("not_a_device", "No passkey of yours is on this device.");
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (!first)
    throw new DeviceError("no_prf", "This passkey can’t hold your secret key. Try a passkey on your phone or computer instead.");
  const bytes = first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  return { credentialId: b64url(new Uint8Array(credential.rawId)), key: await deviceKeyFromPrf(bytes) };
}

/**
 * A passkey of this person's on this device to make a device of. `fresh`
 * adds one first, as a browser joining with the secret usually has none;
 * the browser refuses a second one for the same person here, and the one
 * already here is used.
 */
async function passkeyForDevice(name: string, fresh: boolean) {
  if (fresh || (await passkeys()).length === 0)
    await addPasskey(name).catch((failure: Error) => {
      if (failure.name !== "InvalidStateError") throw failure;
    });
  return devicePasskey((await passkeys()).map((p) => p.credentialID));
}

/** The device row for this passkey, its copy of the secret locked to its own key. */
async function deviceFor(userId: string, root: Root, secret: Secret, name: string, fresh: boolean) {
  const { credentialId, key } = await passkeyForDevice(name, fresh);
  return {
    credential_id: credentialId,
    name,
    public_key: key.publicKey,
    vouch: await vouch(root, deviceStatement({ userId, credentialId, publicKey: key.publicKey })),
    root_copy: await sealTo(key.publicKey, encoder.encode(secret), contexts.device(userId, credentialId)),
  };
}

/** Sets up the person's secret with this browser as its first device, then locks their accounts. */
export async function setUpSecret(userId: string, secret: Secret, name: string): Promise<number> {
  const root = await rootOf(secret);
  const device = await deviceFor(userId, root, secret, name, false);
  await api("/v1/keys/root", "POST", {
    vouch_public_key: root.vouchPublicKey,
    lock_public_key: root.lock.publicKey,
    device,
  });
  return (await api<{ locked: number }>("/v1/keys/lock", "POST", {})).locked;
}

/** Adds this browser as a device, from the secret the person typed. */
export async function addThisBrowser(userId: string, typed: string, name: string): Promise<void> {
  const secret = await parseSecret(typed).catch((failure: Error) => {
    throw new DeviceError("wrong_secret", `Check your secret key: ${failure.message}.`);
  });
  const root = await rootOf(secret);
  const { root: kept } = await keysView();
  if (!kept || kept.vouch_public_key !== root.vouchPublicKey)
    throw new DeviceError("wrong_secret", "That isn’t your secret key. Check it and try again.");
  await api("/v1/keys/devices", "POST", await deviceFor(userId, root, secret, name, true));
}

/** The person's secret, opened on this device with its passkey. */
async function openSecret(userId: string): Promise<Secret> {
  const { devices } = await keysView();
  const passkeys = devices.filter((d) => d.kind === "passkey").map((d) => d.credential_id);
  const { credentialId, key } = await devicePasskey(passkeys);
  const device = devices.find((d) => d.credential_id === credentialId);
  if (!device) throw new DeviceError("not_a_device", "This passkey isn’t one of your devices yet.");
  const { root_copy } = await api<{ root_copy: string }>(`/v1/keys/devices/${device.id}/root`);
  return parseSecret(decoder.decode(await openWith(key, root_copy, contexts.device(userId, credentialId))));
}

/** The person's root, opened on this device with its passkey. */
export async function openRoot(userId: string): Promise<Root> {
  return rootOf(await openSecret(userId));
}

/** Where this browser remembers the passkey it asked to join with, so it does not approve itself; kept at sign-out. */
const ASKED = JOIN_KEY;

/** Whether `join` is this browser's own ask. */
export const askedHere = (join: Join) => localStorage.getItem(ASKED) === join.credential_id;

/** Whether this browser's ask to join was approved: its passkey is a device now. Forgets the ask. */
export function joinedHere(view: KeysView): boolean {
  const asked = localStorage.getItem(ASKED);
  if (!asked || !view.devices.some((d) => d.credential_id === asked)) return false;
  localStorage.removeItem(ASKED);
  return true;
}

/** The code a device asking to join shows, and the person types on one they have (D206). */
export const codeOf = (userId: string, join: Pick<Join, "credential_id" | "public_key">) =>
  joinCode({ userId, credentialId: join.credential_id, publicKey: join.public_key });

/**
 * Asks to make this browser a device from one the person already has
 * (D206): a passkey here, whose key the other device locks the secret to.
 */
export async function askToJoin(name: string): Promise<void> {
  const { credentialId, key } = await passkeyForDevice(name, true);
  await api("/v1/keys/join", "POST", { credential_id: credentialId, name, public_key: key.publicKey });
  localStorage.setItem(ASKED, credentialId);
}

/** Ends an ask to join, from the browser that asked or a device declining it. */
export async function endJoin(): Promise<void> {
  await api("/v1/keys/join", "DELETE");
  localStorage.removeItem(ASKED);
}

/**
 * Approves a device asking to join, on one of the person's devices, once
 * they typed the code it shows: the passkey here opens the secret, which is
 * locked to the new device's key, and the root vouches for it.
 */
export async function approveJoin(userId: string, join: Join, typed: string): Promise<void> {
  if (typed.replace(/\D/g, "") !== (await codeOf(userId, join)))
    throw new DeviceError("wrong_code", `That isn’t the code ${join.name} shows. Check it and try again.`);
  const secret = await openSecret(userId);
  const root = await rootOf(secret);
  const credentialId = join.credential_id;
  await api("/v1/keys/devices", "POST", {
    kind: join.kind,
    credential_id: credentialId,
    name: join.name,
    public_key: join.public_key,
    vouch: await vouch(root, deviceStatement({ userId, credentialId, publicKey: join.public_key })),
    root_copy: await sealTo(join.public_key, encoder.encode(secret), contexts.device(userId, credentialId)),
  });
}

/**
 * Each locked account's key, opened with the root, as the consent decision
 * sends them: the person's own, and others' they hold under a permission,
 * locked to their root (D202).
 */
export async function accountKeys(userId: string, root: Root) {
  const [{ accounts }, { held }] = await Promise.all([
    api<{ accounts: { connection_id: string; account_key: string }[] }>("/v1/keys/accounts"),
    api<{ held: { permission_id: string; connection_id: string; held_key: string }[] }>("/v1/keys/held"),
  ]);
  return Promise.all([
    ...accounts.map(async (account) => ({
      connection_id: account.connection_id,
      account_key: b64url(await openAccountKey(root, account.account_key, contexts.account(userId, account.connection_id))),
    })),
    ...held.map(async (h) => ({
      connection_id: h.connection_id,
      permission_id: h.permission_id,
      account_key: b64url(await openAccountKey(root, h.held_key, contexts.held(h.permission_id, h.connection_id, userId))),
    })),
  ]);
}

/** One locked account's key, opened, as the consent decision hands it on (D201). */
export interface HandedKey {
  connection_id: string;
  permission_id?: string;
  account_key: string;
}

/** An agent's sign-in waiting for the person's phone (D231). */
export interface PhoneAsk {
  /** The two digits the person types on their phone. */
  code: string;
  /** Opens the ask in the deployment's app, on this phone. */
  apps: { platform: "ios" | "android"; url: string }[];
  /** Settles with the account keys once a phone answers; fails once the ask ends. */
  answer(stopped: () => boolean): Promise<HandedKey[] | null>;
}

/** Thrown when the phone's ask ended without an answer. */
export class AskEnded extends Error {
  constructor() {
    super("The request to your phone ended. Try again.");
  }
}

/**
 * Asks the person's phones to unlock their accounts for an agent signing in
 * on this browser, which is not a device (D231): a one-time key here, which
 * the phone locks the account keys to once the person types the number.
 */
export async function askPhone(userId: string, clientId: string): Promise<PhoneAsk> {
  const pair = await x25519FromBytes(crypto.getRandomValues(new Uint8Array(32)));
  const asked = await api<{ apps: PhoneAsk["apps"] }>("/v1/keys/sign-in", "POST", {
    client_id: clientId,
    public_key: pair.publicKey,
  });
  return {
    code: await signInCode({ userId, publicKey: pair.publicKey }),
    apps: asked.apps,
    async answer(stopped) {
      while (!stopped()) {
        const { ask } = await api<{ ask: { public_key: string; answer: string | null } | null }>(
          "/v1/keys/sign-in",
          "GET",
          undefined,
          { quiet: true },
        );
        if (ask?.public_key !== pair.publicKey) throw new AskEnded();
        if (ask.answer) {
          const opened = await openWith(pair, ask.answer, contexts.signIn(userId, pair.publicKey));
          return JSON.parse(new TextDecoder().decode(opened)) as HandedKey[];
        }
        await new Promise((done) => setTimeout(done, 2_000));
      }
      return null;
    },
  };
}

/** Ends this person's ask of their phones. */
export const endPhoneAsk = () => api("/v1/keys/sign-in", "DELETE", undefined, { quiet: true });

/** What the owner's device needs to approve a request over locked accounts (`GET /v1/requests/{id}/keys`). */
interface RequestKeys {
  accounts: { id: string; connection_id: string; account_key: string }[];
  agents: { id: string; public_key: string }[];
  holder_lock_key: string | null;
  owner_id: string;
  holder_id: string;
  capability: string;
}

/**
 * The device's approval of a request over the locked accounts among
 * `approveIds` (D202): with the passkey, each account's key locked to the
 * holder's agent keys and root, signed by the root. Null when none of them
 * is locked, so the approval needs no device.
 */
export async function deviceApproval(userId: string, requestId: string, approveIds: string[]) {
  const keys = await api<RequestKeys>(`/v1/requests/${requestId}/keys`);
  const chosen = keys.accounts.filter((a, i, all) => approveIds.includes(a.id) && all.findIndex((b) => b.connection_id === a.connection_id) === i);
  if (!chosen.length) return null;
  const root = await openRoot(userId);
  const accounts = await Promise.all(
    chosen.map(async (account) => {
      const key = await openAccountKey(root, account.account_key, contexts.account(userId, account.connection_id));
      return {
        connection_id: account.connection_id,
        held_key: keys.holder_lock_key
          ? await lockAccountKey(keys.holder_lock_key, key, contexts.held(requestId, account.connection_id, keys.holder_id))
          : null,
        copies: await Promise.all(
          keys.agents.map(async (agent) => ({
            agent_key_id: agent.id,
            account_key: await lockAccountKey(agent.public_key, key, contexts.agent(requestId, account.connection_id, agent.id)),
          })),
        ),
      };
    }),
  );
  const signature = await vouch(
    root,
    approvalStatement({
      permissionId: requestId,
      ownerId: keys.owner_id,
      holderId: keys.holder_id,
      capability: keys.capability,
      connectionIds: accounts.map((a) => a.connection_id),
      agentKeyIds: keys.agents.map((a) => a.id),
      holderLockKey: keys.holder_lock_key,
    }),
  );
  return { signature, accounts };
}

/**
 * Replaces the person's secret key with `fresh` (D207), from this device:
 * its passkey opens the old root, which signs the new one in and opens every
 * account key it locked; each is locked again to the new root, and each
 * device gets the new secret locked to its own key. The server takes all of
 * it in one write or none; a device or account that came or went meanwhile
 * is refused, and this tries once more.
 */
export async function replaceSecret(userId: string, fresh: Secret): Promise<void> {
  const old = await openRoot(userId);
  const next = await rootOf(fresh);
  const body = async () => {
    const [{ devices }, { accounts }, { held }] = await Promise.all([
      keysView(),
      api<{ accounts: { connection_id: string; account_key: string }[] }>("/v1/keys/accounts"),
      api<{ held: { permission_id: string; connection_id: string; held_key: string }[] }>("/v1/keys/held"),
    ]);
    const again = async (sealed: string, place: string) => lockAccountKey(next.lock.publicKey, await openAccountKey(old, sealed, place), place);
    return {
      vouch_public_key: next.vouchPublicKey,
      lock_public_key: next.lock.publicKey,
      old_vouch: await vouch(old, rotationStatement({ userId, vouchPublicKey: next.vouchPublicKey, lockPublicKey: next.lock.publicKey })),
      devices: await Promise.all(
        devices.map(async (d) => ({
          id: d.id,
          vouch: await vouch(next, deviceStatement({ userId, credentialId: d.credential_id, publicKey: d.public_key })),
          root_copy: await sealTo(d.public_key, encoder.encode(fresh), contexts.device(userId, d.credential_id)),
        })),
      ),
      accounts: await Promise.all(
        accounts.map(async (a) => ({ connection_id: a.connection_id, account_key: await again(a.account_key, contexts.account(userId, a.connection_id)) })),
      ),
      held: await Promise.all(
        held.map(async (h) => ({
          permission_id: h.permission_id,
          connection_id: h.connection_id,
          held_key: await again(h.held_key, contexts.held(h.permission_id, h.connection_id, userId)),
        })),
      ),
    };
  };
  try {
    await api("/v1/keys/root/replace", "POST", await body());
  } catch (failure) {
    if ((failure as { reason?: string }).reason !== "keys_changed") throw failure;
    await api("/v1/keys/root/replace", "POST", await body());
  }
}

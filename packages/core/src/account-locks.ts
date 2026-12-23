/**
 * Locked accounts (D200). Once a person locks their accounts, each one's
 * provider tokens are locked with a key of its own (Row A), and the server
 * keeps that key only locked: to the person's root (Row K), which only their
 * devices open, and to each agent key that may use the account (Row B),
 * which opens only during that agent's own calls, from the key its token
 * carries (`./agent-keys.ts`). A copy of the database and the deploy secret
 * together open none of them.
 *
 * The server makes an account's key, and the copies it can, only while it
 * holds the account's tokens anyway: when the person locks their accounts,
 * and when they connect one. A person's device makes the rest (an agent
 * that signed in since), opening Row K with the root.
 */
import {
  approvalStatement,
  b64url,
  contexts,
  deviceStatement,
  fromB64url,
  KeyMismatchError,
  lockAccountKey,
  lockWithCode,
  makeAccountKey,
  openAccountKey,
  openWithCode,
  rotationStatement,
  vouched,
} from '@embassys/keys';
import type { Bytes } from '@embassys/keys';
import type {
  AccountCopy,
  AccountLock,
  AgentKeyStore,
  Connection,
  ConnectionStore,
  HeldKey,
  Id,
  KeyStore,
  Permission,
  PermissionStore,
  RootKey,
} from '@embassys/storage';
import * as z from 'zod';
import type { AgentKeys, OpenedAgentKey } from './agent-keys.ts';
import { AccessError } from './errors.ts';
import { KeyChainError } from './key-chain.ts';
import { SEALED } from './sealed.ts';
import type { Box, Vault } from './vault.ts';

/** The calling agent's key, as its access token carries it (D198): what opens the accounts locked to it. */
export interface AgentUnlock {
  userId: Id<'user'>;
  clientId: string;
  /** The `agent_key` claim, sealed by the vault. */
  agentKey: string;
}

/** The unlock for a caller whose token carries an agent key; none otherwise. */
export function unlockOf(caller: {
  userId: Id<'user'>;
  clientId: string;
  agentKey?: string | null | undefined;
}): AgentUnlock | undefined {
  return caller.agentKey
    ? { userId: caller.userId, clientId: caller.clientId, agentKey: caller.agentKey }
    : undefined;
}

/** An account's new key, with what to store for it. */
export interface NewAccountKey {
  key: Bytes;
  /** Row K, sealed by the vault. */
  accountKey: string;
  copies: Omit<AccountCopy, 'connectionId'>[];
}

export interface AccountLocksOptions {
  keys: KeyStore;
  agentKeyStore: AgentKeyStore;
  agentKeys: AgentKeys;
  permissions: PermissionStore;
  connections: ConnectionStore;
  vault: Vault;
  now?: () => Date;
}

/**
 * A person's new root as a device of theirs sends it (D207): its public
 * keys, the old root's signature over them, and everything the old root
 * locked, locked again by the device to the new one.
 */
export interface RootReplacement {
  vouchPublicKey: string;
  lockPublicKey: string;
  /** The old root's vouch key's signature over `rotationStatement`. */
  oldVouch: string;
  /** Each device's vouch by the new root and its copy of the new secret (Row D). */
  devices: { id: Id<'deviceKey'>; vouch: string; rootCopy: string }[];
  /** Each locked account's key locked to the new root (Row K). */
  accounts: { connectionId: Id<'connection'>; accountKey: string }[];
  /** Each account key others gave them, locked to the new root (Row H). */
  held: { permissionId: Id<'permission'>; connectionId: Id<'connection'>; heldKey: string }[];
}

/** How long a hand-off waits for the assistant to exchange its code: as long as the code lasts. */
const HANDOFF_MS = 10 * 60 * 1000;

const handedOff = z.object({
  accounts: z.array(
    z.object({ connection: z.string(), key: z.string(), permission: z.string().nullish() }),
  ),
});

async function codeHash(code: string): Promise<string> {
  return b64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))),
  );
}

const LOCKED_MESSAGE =
  'this account is locked; its owner unlocks it for this assistant from one of their devices';

export class AccountLocks {
  private readonly options: AccountLocksOptions;
  private readonly rowK: Box<string, string>;
  private readonly rowB: Box<string, Omit<AccountCopy, 'sealed'>>;
  private readonly rowH: Box<string, Omit<HeldKey, 'sealed'>>;
  private readonly handoffs: Box<string, { userId: string; clientId: string }>;
  private readonly rowD: Box<string, { userId: string; credentialId: string }>;
  /** Each call's agent key, opened once however many accounts it reads. */
  private readonly opened = new WeakMap<AgentUnlock, Promise<OpenedAgentKey | null>>();

  constructor(options: AccountLocksOptions) {
    this.options = options;
    this.rowK = options.vault.box(SEALED.accountKey, z.string().min(1));
    this.rowB = options.vault.box(SEALED.accountCopy, z.string().min(1));
    this.rowH = options.vault.box(SEALED.heldKey, z.string().min(1));
    this.handoffs = options.vault.box(SEALED.accountHandoff, z.string().min(1));
    this.rowD = options.vault.box(SEALED.rootCopy, z.string().min(1));
  }

  /**
   * Replaces the person's root (D207), from a device that opened the old
   * one: the old root must sign the new one, the new one vouch for every
   * device, and every locked account and live held key come locked to it,
   * all in one write. `keys_changed` when a device, account or held key
   * came or went meanwhile, so the device tries again.
   */
  async replaceRoot(userId: Id<'user'>, next: RootReplacement): Promise<void> {
    const { keys } = this.options;
    const root = await keys.root(userId);
    if (!root?.lockPublicKey) throw new KeyChainError('root_missing', 'set up your secret first');
    const statement = rotationStatement({
      userId,
      vouchPublicKey: next.vouchPublicKey,
      lockPublicKey: next.lockPublicKey,
    });
    if (!(await vouched(root.vouchPublicKey, statement, next.oldVouch)))
      throw new KeyChainError('vouch_invalid', 'your current secret did not sign the new one');
    const devices = await keys.devices(userId);
    const accounts = await keys.accountKeys(userId);
    const held = await this.heldKeys(userId);
    const same = (a: string[], b: string[]) =>
      a.length === b.length && new Set([...a, ...b]).size === a.length;
    if (
      !same(
        devices.map((d) => d.id),
        next.devices.map((d) => d.id),
      ) ||
      !same(
        accounts.map((a) => a.connectionId),
        next.accounts.map((a) => a.connectionId),
      ) ||
      !same(
        held.map((h) => `${h.permissionId} ${h.connectionId}`),
        next.held.map((h) => `${h.permissionId} ${h.connectionId}`),
      )
    )
      throw new KeyChainError('keys_changed', 'your devices or accounts changed; try again');
    const sealedDevices = await Promise.all(
      next.devices.map(async (sent) => {
        const device = devices.find((d) => d.id === sent.id)!;
        const vouchFor = deviceStatement({
          userId,
          credentialId: device.credentialId,
          publicKey: device.publicKey,
        });
        if (!(await vouched(next.vouchPublicKey, vouchFor, sent.vouch)))
          throw new KeyChainError('vouch_invalid', 'the new secret did not vouch for a device');
        return {
          id: device.id,
          vouch: sent.vouch,
          rootCopy: await this.rowD.seal(sent.rootCopy, {
            userId,
            credentialId: device.credentialId,
          }),
        };
      }),
    );
    await keys.rotateRoot(userId, {
      root: { vouchPublicKey: next.vouchPublicKey, lockPublicKey: next.lockPublicKey },
      devices: sealedDevices,
      accountKeys: await Promise.all(
        next.accounts.map(async (a) => ({
          connectionId: a.connectionId,
          sealed: await this.rowK.seal(a.accountKey, a.connectionId),
        })),
      ),
      held: await Promise.all(
        next.held.map(async (h) => {
          const place = {
            permissionId: h.permissionId,
            connectionId: h.connectionId,
            holderId: userId,
          };
          return { ...place, sealed: await this.rowH.seal(h.heldKey, place) };
        }),
      ),
    });
  }

  /** The person's root when their accounts are locked; null while they are not. */
  async lockedRoot(ownerId: Id<'user'>): Promise<(RootKey & { lockPublicKey: string }) | null> {
    const root = await this.options.keys.root(ownerId);
    return root?.lockedAt && root.lockPublicKey
      ? (root as RootKey & { lockPublicKey: string })
      : null;
  }

  /** Locks the person's accounts from now on; `root_missing` when they have no root to lock them to. */
  async markLocked(ownerId: Id<'user'>) {
    if (!(await this.options.keys.setLocked(ownerId, this.now())))
      throw new AccessError('root_missing', 'set up your secret first');
    return (await this.lockedRoot(ownerId))!;
  }

  /**
   * A new key for `row`, locked to the owner's root, with a copy for each of
   * the owner's own agent keys and for each agent key of the people the
   * owner's live permissions over it are for.
   */
  async newKey(row: Connection, root: { lockPublicKey: string }): Promise<NewAccountKey> {
    const { agentKeyStore, permissions } = this.options;
    const key = makeAccountKey();
    const sealedK = await lockAccountKey(
      root.lockPublicKey,
      key,
      contexts.account(row.ownerId, row.id),
    );
    const now = this.now();
    const holders = (await permissions.list({ ownerId: row.ownerId })).filter(
      (p) =>
        p.status === 'approved' &&
        p.holderId !== row.ownerId &&
        p.connectionIds.includes(row.id) &&
        (!p.validUntil || p.validUntil > now),
    );
    const targets: {
      agentKeyId: Id<'agentKey'>;
      publicKey: string;
      permissionId: Id<'permission'> | null;
    }[] = [];
    for (const agent of await agentKeyStore.list(row.ownerId))
      targets.push({ agentKeyId: agent.id, publicKey: agent.publicKey, permissionId: null });
    for (const permission of holders)
      for (const agent of await agentKeyStore.list(permission.holderId))
        targets.push({
          agentKeyId: agent.id,
          publicKey: agent.publicKey,
          permissionId: permission.id,
        });
    const copies = await Promise.all(
      targets.map(async ({ agentKeyId, publicKey, permissionId }) => {
        const place = { connectionId: row.id, agentKeyId, permissionId };
        const locked = await lockAccountKey(
          publicKey,
          key,
          contexts.agent(permissionId, row.id, agentKeyId),
        );
        return { agentKeyId, permissionId, sealed: await this.rowB.seal(locked, place) };
      }),
    );
    return { key, accountKey: await this.rowK.seal(sealedK, row.id), copies };
  }

  /** Whether dispatch needs the agent's key, without opening the account. */
  async isLocked(id: Id<'connection'>): Promise<boolean> {
    return (await this.options.keys.accountKey(id)) !== null;
  }

  /** Stores a locked account: its Row K, copies and locked tokens, in one write. */
  async lockAccount(lock: AccountLock): Promise<void> {
    await this.options.keys.lockAccount(lock);
  }

  /**
   * The key of a locked account, opened with the calling agent's copy:
   * `account_locked` when the call carries no agent key or the account has
   * no copy for it.
   */
  async keyFor(row: Connection, unlock: AgentUnlock | undefined): Promise<Bytes> {
    const agent = unlock ? await this.agent(unlock) : null;
    if (!agent) throw new AccessError('account_locked', LOCKED_MESSAGE);
    for (const copy of await this.options.keys.copies(row.id, agent.id)) {
      try {
        const locked = await this.rowB.open(copy.sealed, copy);
        return await openAccountKey(
          agent,
          locked,
          contexts.agent(copy.permissionId, row.id, agent.id),
        );
      } catch (error) {
        if (!(error instanceof KeyMismatchError)) throw error;
      }
    }
    throw new AccessError('account_locked', LOCKED_MESSAGE);
  }

  /** The owner's locked accounts with their Row K, for a device to open with the root. */
  async accountKeys(ownerId: Id<'user'>) {
    const rows = await this.options.keys.accountKeys(ownerId);
    return Promise.all(
      rows.map(async (row) => ({
        connectionId: row.connectionId,
        accountKey: await this.rowK.open(row.sealed, row.connectionId),
      })),
    );
  }

  /**
   * Copies of the owner's account keys a device locked to one of their own
   * agent keys: `not_found` when the agent key or an account is not theirs,
   * or the account is not locked.
   */
  async addOwnCopies(
    ownerId: Id<'user'>,
    agentKeyId: Id<'agentKey'>,
    copies: { connectionId: Id<'connection'>; accountKey: string }[],
  ): Promise<number> {
    const { keys, agentKeyStore, connections } = this.options;
    const agent = await agentKeyStore.get(agentKeyId);
    if (agent?.userId !== ownerId)
      throw new AccessError('not_found', 'no assistant of yours has that key');
    const locked = new Set((await keys.accountKeys(ownerId)).map((row) => row.connectionId));
    for (const copy of copies) {
      const row = await connections.get(copy.connectionId, ownerId);
      if (!row || !locked.has(copy.connectionId))
        throw new AccessError('not_found', 'no locked account of yours has that ID');
    }
    await keys.addCopies(
      await Promise.all(
        copies.map(async (copy) => {
          const place = { connectionId: copy.connectionId, agentKeyId, permissionId: null };
          return { ...place, sealed: await this.rowB.seal(copy.accountKey, place) };
        }),
      ),
    );
    return copies.length;
  }

  /** `not_found` unless each of `connectionIds` is a locked account of the owner's. */
  async checkLocked(ownerId: Id<'user'>, connectionIds: string[]): Promise<void> {
    const locked = new Set<string>(
      (await this.options.keys.accountKeys(ownerId)).map((r) => r.connectionId),
    );
    if (connectionIds.some((id) => !locked.has(id)))
      throw new AccessError('not_found', 'no locked account of yours has that ID');
  }

  /**
   * The accounts a person may hand their agents: their own locked ones, and
   * others' under live permissions locked to their root (D202), as
   * `permission:connection` (`own` for their own).
   */
  private async handable(userId: Id<'user'>): Promise<Set<string>> {
    return new Set([
      ...(await this.options.keys.accountKeys(userId)).map((r) => `own:${r.connectionId}`),
      ...(await this.heldKeys(userId)).map((h) => `${h.permissionId}:${h.connectionId}`),
    ]);
  }

  /**
   * `not_found` unless each account is one the person may hand their
   * agents: their own locked accounts, and those under live permissions
   * they hold whose keys are locked to their root.
   */
  async checkHanded(
    userId: Id<'user'>,
    accounts: { connectionId: string; permissionId?: string | null }[],
  ): Promise<void> {
    const handable = await this.handable(userId);
    if (accounts.some((a) => !handable.has(`${a.permissionId ?? 'own'}:${a.connectionId}`)))
      throw new AccessError('not_found', 'no locked account you hold has that ID');
  }

  /**
   * Keeps account keys a person's device opened for an assistant they are
   * letting in (D201), until it exchanges `code`, the authorization code
   * just issued to it: locked with a key from the code, which the server
   * keeps only as a hash. Each is one of their own locked accounts, or
   * someone else's under a permission they hold (D202). `not_found` for any
   * other.
   */
  async handOff(
    owner: { userId: Id<'user'>; clientId: string },
    code: string,
    accounts: { connectionId: string; accountKey: Bytes; permissionId?: string | null }[],
  ): Promise<void> {
    await this.checkHanded(owner.userId, accounts);
    const plain = new TextEncoder().encode(
      JSON.stringify({
        accounts: accounts.map((a) => ({
          connection: a.connectionId,
          key: b64url(a.accountKey),
          permission: a.permissionId ?? null,
        })),
      }),
    );
    const sealedCode = await lockWithCode(code, plain, `${owner.userId}\n${owner.clientId}`);
    await this.options.keys.addHandoff(
      {
        codeHash: await codeHash(code),
        userId: owner.userId,
        clientId: owner.clientId,
        sealed: await this.handoffs.seal(sealedCode, owner),
        expiresAt: new Date(this.now().getTime() + HANDOFF_MS),
      },
      this.now(),
    );
  }

  /**
   * Gives the assistant's new key the accounts its sign-in was handed, when
   * it exchanges `code`: each account key locked to the agent key (Row B).
   * Nothing when there is no hand-off for the code, or it is someone else's.
   */
  async receive(
    owner: { userId: Id<'user'>; clientId: string },
    code: string,
    agent: { id: Id<'agentKey'>; publicKey: string },
  ): Promise<number> {
    const handoff = await this.options.keys.takeHandoff(await codeHash(code));
    if (
      !handoff ||
      handoff.userId !== owner.userId ||
      handoff.clientId !== owner.clientId ||
      handoff.expiresAt <= this.now()
    )
      return 0;
    const sealed = await this.handoffs.open(handoff.sealed, owner);
    const plain = await openWithCode(code, sealed, `${owner.userId}\n${owner.clientId}`);
    const { accounts } = handedOff.parse(JSON.parse(new TextDecoder().decode(plain)));
    // Still theirs to hand on: a permission may have ended meanwhile.
    const handable = await this.handable(owner.userId);
    const copies = await Promise.all(
      accounts
        .filter((a) => handable.has(`${a.permission ?? 'own'}:${a.connection}`))
        .map(async (a) => {
          const permissionId = (a.permission ?? null) as Id<'permission'> | null;
          const place = {
            connectionId: a.connection as Id<'connection'>,
            agentKeyId: agent.id,
            permissionId,
          };
          const locked = await lockAccountKey(
            agent.publicKey,
            fromB64url(a.key),
            contexts.agent(permissionId, a.connection, agent.id),
          );
          return { ...place, sealed: await this.rowB.seal(locked, place) };
        }),
    );
    await this.options.keys.addCopies(copies);
    return copies.length;
  }

  /**
   * What the owner's device needs to approve `permission` over locked
   * accounts (D202): the holder's agent keys, and their root's lock key when
   * their accounts have advanced protection.
   */
  async holderKeys(permission: Permission) {
    const holderRoot = await this.lockedRoot(permission.holderId);
    return {
      agents: await this.options.agentKeyStore.list(permission.holderId),
      holderLockKey: holderRoot?.lockPublicKey ?? null,
    };
  }

  /**
   * Keeps a device's approval of `permission`, already approved over
   * `connectionIds`: the owner's root's signature over what it gave, each
   * account key it locked to one of the holder's agent keys (Row B), and to
   * the holder's root (Row H) when they have one, so their devices give it
   * to their later agents. `approval_signature_invalid` unless the owner's
   * root signed it; `not_found` for an account the permission does not
   * cover or that is not a locked one of the owner's, or an agent key not
   * the holder's.
   */
  async approve(
    permission: Permission,
    connectionIds: readonly Id<'connection'>[],
    approval: {
      signature: string;
      accounts: {
        connectionId: string;
        heldKey: string | null;
        copies: { agentKeyId: string; accountKey: string }[];
      }[];
    },
  ): Promise<void> {
    const { keys, agentKeyStore } = this.options;
    const root = await this.lockedRoot(permission.ownerId);
    if (!root) throw new AccessError('root_missing', 'your accounts have no advanced protection');
    const holderRoot = await this.lockedRoot(permission.holderId);
    const holderLockKey = holderRoot?.lockPublicKey ?? null;
    const statement = approvalStatement({
      permissionId: permission.id,
      ownerId: permission.ownerId,
      holderId: permission.holderId,
      capability: permission.capability,
      connectionIds: approval.accounts.map((a) => a.connectionId),
      agentKeyIds: approval.accounts.flatMap((a) => a.copies.map((c) => c.agentKeyId)),
      holderLockKey,
    });
    if (!(await vouched(root.vouchPublicKey, statement, approval.signature)))
      throw new AccessError(
        'approval_signature_invalid',
        'this approval was not signed by one of your devices',
      );
    const covered = new Set<string>(connectionIds);
    const accounts = approval.accounts.map((a) => a.connectionId);
    if (accounts.some((id) => !covered.has(id)))
      throw new AccessError('not_found', 'this permission does not cover that account');
    await this.checkLocked(permission.ownerId, accounts);
    for (const agentKeyId of new Set(
      approval.accounts.flatMap((a) => a.copies.map((c) => c.agentKeyId)),
    )) {
      const agent = await agentKeyStore.get(agentKeyId as Id<'agentKey'>);
      if (agent?.userId !== permission.holderId)
        throw new AccessError('not_found', 'no assistant of theirs has that key');
    }
    const copies = await Promise.all(
      approval.accounts.flatMap((account) =>
        account.copies.map(async (copy) => {
          const place = {
            connectionId: account.connectionId as Id<'connection'>,
            agentKeyId: copy.agentKeyId as Id<'agentKey'>,
            permissionId: permission.id,
          };
          return { ...place, sealed: await this.rowB.seal(copy.accountKey, place) };
        }),
      ),
    );
    // Kept only for a holder whose root the statement named.
    const held = holderLockKey
      ? await Promise.all(
          approval.accounts
            .filter((a) => a.heldKey)
            .map(async (a) => {
              const place = {
                permissionId: permission.id,
                connectionId: a.connectionId as Id<'connection'>,
                holderId: permission.holderId,
              };
              return { ...place, sealed: await this.rowH.seal(a.heldKey!, place) };
            }),
        )
      : [];
    await keys.addApproval(
      {
        permissionId: permission.id,
        statement,
        signature: approval.signature,
        signedAt: this.now(),
      },
      copies,
      held,
    );
  }

  /**
   * The account keys locked to this person's root under permissions they
   * hold that are still live, for their device to open and give its agents.
   */
  async heldKeys(holderId: Id<'user'>) {
    const now = this.now();
    const live = new Set(
      (await this.options.permissions.list({ holderId }))
        .filter((p) => p.status === 'approved' && (!p.validUntil || p.validUntil > now))
        .map((p) => p.id as string),
    );
    const rows = (await this.options.keys.heldKeys(holderId)).filter((row) =>
      live.has(row.permissionId),
    );
    return Promise.all(
      rows.map(async (row) => ({
        permissionId: row.permissionId,
        connectionId: row.connectionId,
        heldKey: await this.rowH.open(row.sealed, row),
      })),
    );
  }

  private agent(unlock: AgentUnlock): Promise<OpenedAgentKey | null> {
    let opened = this.opened.get(unlock);
    if (!opened) {
      opened = this.options.agentKeys.open(unlock.agentKey, unlock);
      this.opened.set(unlock, opened);
    }
    return opened;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

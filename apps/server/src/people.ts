/**
 * The people on this server as the core and the hooks see them: found by
 * username, address or a nickname the asker gave them, added by a hook, and
 * deleted with their username held.
 */
import { STAND_IN_DOMAIN, type Account, type EmbassyAuth } from '@embassys/auth';
import { parseAddress } from '@embassys/central';
import type { Connections, People, Person } from '@embassys/core';
import type { Id, Storage } from '@embassys/storage';
import { nicknamed } from './nicknames.ts';
import type { EmbassyHooks, HookContext } from './embassy.ts';

/** How long a deleted person's username stays reserved, so nobody else takes it at once. */
const USERNAME_HOLD_DAYS = 90;

/** An email address, as a target names one: a domain with a dot, unlike `name@server`. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** An account as the core knows a person. */
export function personOf(account: {
  id: Id<'user'>;
  email: string;
  username: string | null;
  name: string;
  requireOwnAgentApproval?: boolean;
}): Person {
  return {
    id: account.id,
    email: account.email,
    username: account.username,
    name: account.name,
    ...(account.requireOwnAgentApproval ? { requireOwnAgentApproval: true } : {}),
  };
}

/** Whether a username is held for someone who left. */
export function reservedIn(storage: Storage): (name: string) => Promise<boolean> {
  return (name) => storage.system.reservedUsernames.isReserved(name);
}

/** Whether an address asked not to get requests from someone (D129). */
export type Blocked = (email: string, askerId: Id<'user'>) => Promise<boolean>;
/** Whether a block stands between someone asking and the person they ask (D144). */
export type BlockedBetween = (askerId: Id<'user'>, target: Account) => Promise<boolean>;

/**
 * The people port for the core, and what a hook may do with them. `federation`
 * is this server's name in the directory, so `ann@<this server>` is ann here.
 * A guest with no sign-in of their own is `invited` (D129); one whose address
 * asked not to get the asker's requests is not found, as an unknown address
 * is not, and the hook is not asked for such an address. Nor is someone who
 * blocked the asker, or whom the asker blocked (D144).
 */
export function people(
  auth: EmbassyAuth,
  storage: Storage,
  {
    federation,
    hooks,
    blocked = async () => false,
    blockedBetween = async () => false,
  }: {
    federation: string | null;
    hooks: EmbassyHooks;
    blocked?: Blocked;
    blockedBetween?: BlockedBetween;
  },
): { people: People; hookContext: HookContext } {
  /** The person, `invited` while they are a guest with no sign-in of their own. */
  const withStatus = async (account: Account): Promise<Person> =>
    account.guest && !(await auth.sessions.hasSignIn(account.id))
      ? { ...personOf(account), invited: true }
      : personOf(account);
  /**
   * The person to ask, or null for a guest who asked not to be asked by
   * `askerId`, or when a block stands between them.
   */
  const askable = async (account: Account, askerId: Id<'user'> | undefined) => {
    if (askerId && (await blockedBetween(askerId, account))) return null;
    const person = await withStatus(account);
    return person.invited && askerId && (await blocked(account.email, askerId)) ? null : person;
  };
  const hookContext: HookContext = {
    people: {
      signInLink: (person, options = {}) =>
        auth.sessions.firstSignInLink(person.id, options.returnTo ?? '/app'),
      add: async (email, name) => {
        try {
          return personOf(
            await auth.accounts.create({ email, name: name ?? '', role: 'member', guest: true }),
          );
        } catch (error) {
          const found = await auth.accounts.byEmail(email);
          if (found) return personOf(found);
          throw error;
        }
      },
    },
  };
  const found: People = {
    find: async (target, askerId) => {
      const own = federation !== null && parseAddress(target);
      const account = await auth.accounts.byName(
        own && own.tenant === federation ? own.handle : target,
      );
      if (account) return askable(account, askerId ?? undefined);
      // Else someone the asker named privately.
      const id = askerId ? await nicknamed(storage, askerId, target) : null;
      const named = id ? await auth.accounts.find(id) : null;
      return named ? askable(named, askerId ?? undefined) : null;
    },
    get: async (id) => {
      const account = await auth.accounts.find(id);
      return account ? withStatus(account) : null;
    },
    unknownEmail: async (target, askerId) => {
      const email = target.trim().toLowerCase();
      if (!hooks.onUnknownEmail || !EMAIL.test(email)) return null;
      // Refused before the hook, as an address nobody has (D129).
      if (await blocked(email, askerId)) return null;
      const asker = await auth.accounts.find(askerId);
      if (!asker) return null;
      const person = await hooks.onUnknownEmail({ email, asker: personOf(asker) }, hookContext);
      const account = person ? await auth.accounts.find(person.id) : null;
      return account ? withStatus(account) : person;
    },
  };
  return { people: found, hookContext };
}

/** How long a stand-in that never asked anything is kept (D133). */
const IDLE_STAND_IN_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes stand-ins that never asked anything here, a day after they were
 * made (D133); how many went. Their usernames are addresses on other
 * servers, which nobody here can take, so none is held.
 */
export async function sweepStandIns(auth: EmbassyAuth, storage: Storage, now = new Date()) {
  const before = new Date(now.getTime() - IDLE_STAND_IN_MS);
  const idle = await storage.accounts.idleStandIns(STAND_IN_DOMAIN, before, 100);
  for (const id of idle) await auth.accounts.delete(id);
  return idle.length;
}

/** How long an account signed up for with a password waits for its address to be confirmed (D191). */
const UNCONFIRMED_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes accounts someone signed up for with a password and never confirmed
 * the address of, a day on (D191), so nobody can hold an address with one;
 * how many went. Their usernames were never chosen, so none is held.
 */
export async function sweepUnconfirmed(auth: EmbassyAuth, storage: Storage, now = new Date()) {
  const before = new Date(now.getTime() - UNCONFIRMED_MS);
  const unconfirmed = await storage.accounts.unconfirmed(before, 100);
  for (const id of unconfirmed) await auth.accounts.delete(id);
  return unconfirmed.length;
}

/**
 * Deletes an account at once, holding its username for 90 days so nobody can
 * take it and receive what was meant for its owner. Its accounts at providers
 * are removed first, which revokes Embassy's access there.
 */
export async function removeAccount(
  auth: EmbassyAuth,
  storage: Storage,
  connections: Pick<Connections, 'removeAll'>,
  account: Account,
) {
  if (account.username)
    await storage.system.reservedUsernames.reserve(
      account.username,
      new Date(Date.now() + USERNAME_HOLD_DAYS * 24 * 60 * 60 * 1000),
    );
  await connections.removeAll(account.id);
  await auth.accounts.delete(account.id);
}

/**
 * The accounts on this server, managed by the server itself: Better Auth's
 * sign-up is off, so the setup page and accepted invites create accounts
 * here, and the admin page lists, changes and deletes them.
 *
 * Accounts are read from the storage (`Storage.accounts`, D118). Better Auth
 * writes them, so its hooks run and the sessions it keeps beside the database
 * stay current: a new account, a changed profile, a password, a sign-in with
 * the provider. A role changed or an account removed goes to the storage and
 * then to Better Auth's sessions, so a session never outlives either.
 */
import { getOAuthProviderApi, type OAuthOptions, type Scope } from '@better-auth/oauth-provider';
import { appleClaims, type AppleNative } from './apple-native.ts';
import type {
  AccountRecord,
  AccountStore,
  Approval,
  Id,
  RegisteredClient,
  Role,
} from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { MIN_PASSWORD_LENGTH, resetPasswordPage, type BetterAuthInstance } from './auth.ts';
import { STAND_IN_DOMAIN, usernameFor } from './names.ts';
import { OIDC_PROVIDER_ID } from './oidc.ts';

export type { Role };

/** A person's account. */
export type Account = AccountRecord;

export class AccountError extends Error {
  readonly reason:
    | 'exists'
    | 'weak_password'
    | 'not_found'
    | 'username_taken'
    | 'signed_in_elsewhere';

  constructor(reason: AccountError['reason'], message: string) {
    super(message);
    this.name = 'AccountError';
    this.reason = reason;
  }
}

/** Why a password is refused, or null when it is long enough. */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH)
    return `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > 128) return 'Choose a password of at most 128 characters.';
  return null;
}

/** A username someone chooses: the client API's handle, lowercase letters, digits and underscores, 3 to 30 long. */
export const USERNAME_PATTERN = /^[a-z0-9_]{3,30}$/;

/**
 * Names nobody may have, because they would pass for the server or its
 * routes or the service: the list the hosted service reserves, so a username
 * means the same on either, and this server's own name.
 */
export const SYSTEM_USERNAMES: ReadonlySet<string> = new Set([
  'admin',
  'administrator',
  'api',
  'app',
  'billing',
  'embassy',
  'embassys',
  'envoy',
  'help',
  'login',
  'mcp',
  'official',
  'owner',
  'root',
  'security',
  'settings',
  'signup',
  'support',
  'system',
  'team',
  'trust',
  'u',
  'www',
]);

/** Whether a username is held for someone, such as a deleted person (the storage's `reservedUsernames`). */
export type Reserved = (username: string) => Promise<boolean>;

/** What a person may change about their own account; absent fields stay. */
export interface ProfileChange {
  name?: string;
  image?: string | null;
  publicProfile?: boolean;
  requireOwnAgentApproval?: boolean;
  locale?: string;
  timezone?: string;
  /** Chosen by the person, which confirms it. */
  username?: string;
}

export { STAND_IN_DOMAIN };

/**
 * A stand-in: the account here of a person on another server who asks
 * someone here. Its username is their address,
 * such as `ann@family`, which no one here can choose (`USERNAME_PATTERN`); it
 * has no password and is never listed or found as a target.
 */
export function isStandIn(person: { email: string }): boolean {
  return person.email.endsWith(`@${STAND_IN_DOMAIN}`);
}

/** How long a reset link from the admin page works: long enough to hand it over. */
export const RESET_LINK_SECONDS = 24 * 60 * 60;

/** An assistant a person let in: its OAuth client and when they first allowed it. */
export interface AssistantConsent {
  id: string;
  clientId: string;
  createdAt: Date;
}

/** The accounts on this server, as the server reads and changes them (D118). */
export interface Accounts {
  find(id: Id<'user'>): Promise<Account | null>;
  /** The account with this address, in any case; never a stand-in. */
  byEmail(email: string): Promise<Account | null>;
  /** The account with exactly this email address or username, in any case; never a stand-in. */
  byName(target: string): Promise<Account | null>;
  /** Every account people sign in to, oldest first: stand-ins for people on other servers aren't. */
  list(): Promise<Account[]>;
  /**
   * Creates an account for this email address with no way to sign in yet: a
   * password or another sign-in is added later. The address counts as
   * confirmed: whoever runs the server or sent the invite vouches for it.
   * `guest` marks a person a hook added for an address someone's assistant
   * asked, the only account a first sign-in link is made for (D72).
   */
  create(input: {
    email: string;
    name: string;
    role: Role;
    guest?: boolean;
    /** `pending` for someone who waits for the owner's approval (D146). */
    approval?: Approval | null;
  }): Promise<Account>;
  /** Creates an account that signs in with this email and password (`create`). */
  createWithPassword(input: {
    email: string;
    name: string;
    password: string;
    role: Role;
    approval?: Approval | null;
  }): Promise<Account>;
  /**
   * Changes a person's own account. A chosen username is confirmed; when
   * someone else took it in the meantime this throws `username_taken`.
   */
  updateProfile(id: Id<'user'>, change: ProfileChange): Promise<Account>;
  /**
   * Whether `username` can be chosen by the account `id`: it is already
   * theirs, or nobody has it, it is not a system name or held for someone, and
   * it does not look like a generated username (`user_…`).
   */
  usernameAvailable(id: Id<'user'>, username: string): Promise<boolean>;
  /** Gives a username to every account made before usernames existed. */
  backfillUsernames(): Promise<void>;
  /** Changes a role; its sessions carry the new one from their next request. */
  setRole(id: Id<'user'>, role: Role): Promise<void>;
  /**
   * Turns two-step sign-in off for someone who lost both their phone and their
   * backup codes (D192), and signs them out everywhere. False when it was off.
   */
  turnOffTwoStep(id: Id<'user'>): Promise<boolean>;
  countAdmins(): Promise<number>;
  /**
   * Deletes the account with its sessions and sign-in methods. The storage
   * deletes what it owned: connections, the access log, assistants' tokens
   * and consents.
   */
  delete(id: Id<'user'>): Promise<void>;
  /**
   * The stand-in for the person at `address` (`username@server`), made on
   * first contact, with the name they gave shown with their server ("Ann · family").
   */
  standIn(address: string, name: string): Promise<Account>;
  /**
   * A one-time link that lets the account choose a new password, which also
   * signs out its other sessions. It is Better Auth's own reset link, so it
   * lands on the reset page like any other.
   */
  passwordResetLink(
    id: Id<'user'>,
    expiresInSeconds?: number,
  ): Promise<{ url: string; expiresAt: Date }>;
  /** The assistants `userId` has allowed, newest first. */
  consents(userId: Id<'user'>): Promise<AssistantConsent[]>;
  /** An OAuth client's name as it registered, for telling another server which assistant asks. */
  clientName(clientId: string): Promise<string | null>;
  /** Where a registered client is sent back after sign-in; null for no such client. */
  clientRedirects(clientId: string): Promise<string[] | null>;
  /** These registered clients as they registered: name, `software_id` and redirect URIs (D239). */
  clients(clientIds: string[]): Promise<RegisteredClient[]>;
  /**
   * Records that `userId` allowed the assistant `clientId` at `allowedAt`, for
   * code that brings people over from another system where they had let it in
   * (D79). The assistant is then listed as theirs, under its registered name,
   * before it signs in here; it has no token yet, and its next sign-in asks for
   * consent again and lands in the same entry. The client must be one this server
   * finds: a Client ID Metadata Document, fetched now as at its first sign-in,
   * or a client registered here; another server's dynamically registered client
   * is `not_found`, since it registers again when it signs in.
   */
  rememberAssistant(
    userId: Id<'user'>,
    clientId: string,
    allowedAt: Date,
  ): Promise<'remembered' | 'already' | 'not_found'>;
  /** Whether the account has signed in with the admin's OpenID Connect provider. */
  hasOidcSignIn(userId: Id<'user'>): Promise<boolean>;
  /**
   * The providers the account signs in with, of `providers` (Better Auth's
   * IDs, such as `oidc`, `google` and `apple`).
   */
  providerSignIns(userId: Id<'user'>, providers: readonly string[]): Promise<string[]>;
  /**
   * The tokens the admin's OpenID Connect provider gave this account at its
   * last sign-in there, as Better Auth keeps them; null when it has never
   * signed in with the provider. For ending the provider's own session too when
   * the person signs out (D80); they are not checked again here.
   */
  oidcSignInTokens(
    userId: Id<'user'>,
  ): Promise<{ idToken: string | null; accessToken: string | null } | null>;
  /**
   * Records that this account signs in with the admin's OpenID Connect provider
   * as `subject` (its `sub`), as its first sign-in there would, for code that
   * brings people over from another system where the provider already knows
   * them (D76). The provider's subject then finds the account at every sign-in,
   * whatever address it sends, and the account has a sign-in of its own, so no
   * first sign-in link is made for it (D72). Linking again is a no-op; a
   * subject that is another account's, or an account linked to another subject,
   * is refused (`signed_in_elsewhere`). The link means someone only at the
   * provider's current issuer and client: changing either forgets it, as it
   * forgets every other (`forgetOidcSignIns`).
   */
  linkOidcSignIn(userId: Id<'user'>, subject: string): Promise<'linked' | 'already'>;
  /**
   * `linkOidcSignIn` for any provider by Better Auth's ID, such as `google` or
   * `apple` (D190) with the provider's own subject for the person (Google's
   * and Apple's `sub`). A Google subject is the same for every Google client;
   * Apple's is the same only within one Apple developer team.
   */
  linkSignIn(
    userId: Id<'user'>,
    providerId: string,
    subject: string,
  ): Promise<'linked' | 'already'>;
  /**
   * Forgets every account's OpenID Connect sign-in, when the provider changes or
   * is removed: a subject means someone only at the issuer and client that gave
   * it, so a new provider's could otherwise sign in as someone else. People join
   * their accounts again by their verified address.
   */
  forgetOidcSignIns(): Promise<void>;
  /**
   * Forgets every account's sign-in with one provider, by Better Auth's ID,
   * as `forgetOidcSignIns` does for the OpenID Connect provider.
   */
  forgetSignIns(providerId: string): Promise<void>;
}

/** What the accounts are kept with: Better Auth for its writes, the storage for the rest. */
export interface AccountsCore {
  auth: BetterAuthInstance;
  store: AccountStore;
  isReserved: Reserved;
  /** Apple, where people sign in with it: deleting an account revokes its sign-in there (D250). */
  apple?: AppleNative | null | undefined;
}

/** The accounts over Better Auth and the storage. */
export function accountsOf({ auth, store, isReserved, apple }: AccountsCore): Accounts {
  const context = () => auth.$context;
  /** The account a write just made or changed, as the storage reads it. */
  const reread = async (id: string) => {
    const found = await store.find(idOf('user', id));
    if (!found) throw new AccountError('not_found', 'That account is gone.');
    return found;
  };
  const holderOf = async (username: string) => (await store.byUsername(username))?.id ?? null;
  /**
   * A username nobody has yet and nobody is held for, made from the email
   * address's local part. System names are refused only when chosen: the
   * admin vouched for every address here.
   */
  const freeUsername = (email: string) =>
    usernameFor(
      email,
      async (candidate) => Boolean(await holderOf(candidate)) || (await isReserved(candidate)),
    );
  const byEmail = async (email: string) => {
    const found = await store.byEmail(email.trim().toLowerCase());
    return found && !isStandIn(found) ? found : null;
  };

  const accounts: Accounts = {
    find: (id) => store.find(id),
    byEmail,
    async byName(target) {
      const name = target.trim().toLowerCase();
      if (name.includes('@')) return byEmail(name);
      const found = await store.byUsername(name);
      return found && !isStandIn(found) ? found : null;
    },
    async list() {
      return (await store.list()).filter((found) => !isStandIn(found));
    },
    async create(input) {
      const email = input.email.trim().toLowerCase();
      if (await store.byEmail(email))
        throw new AccountError('exists', 'An account with this email address already exists.');
      const user = await (
        await context()
      ).internalAdapter.createUser(
        {
          email,
          name: input.name.trim() || email.split('@')[0]!,
          emailVerified: true,
          role: input.role,
          username: await freeUsername(email),
          guest: input.guest === true,
          ...(input.approval ? { approval: input.approval } : {}),
        },
        { method: 'admin' },
      );
      return reread(user.id);
    },
    async createWithPassword(input) {
      const problem = passwordProblem(input.password);
      if (problem) throw new AccountError('weak_password', problem);
      const user = await accounts.create(input);
      const { internalAdapter, password } = await context();
      await internalAdapter.createAccount({
        userId: user.id,
        providerId: 'credential',
        accountId: user.id,
        password: await password.hash(input.password),
      });
      return user;
    },
    async updateProfile(id, change) {
      const { username, ...rest } = change;
      const fields: Record<string, unknown> = { ...rest };
      if (username !== undefined) Object.assign(fields, { username, usernameConfirmed: true });
      if (Object.keys(fields).length === 0) return reread(id);
      let user: { id: string } | null;
      try {
        // Through Better Auth, so the sessions it keeps carry the change.
        user = await (await context()).internalAdapter.updateUser(id, fields);
      } catch (error) {
        // The unique index caught a race with someone choosing the same name.
        if (username !== undefined && (await holderOf(username)) !== id)
          throw new AccountError('username_taken', 'That username is unavailable.');
        throw error;
      }
      if (!user) throw new AccountError('not_found', 'That account is gone.');
      return reread(user.id);
    },
    async usernameAvailable(id, username) {
      const holder = await holderOf(username);
      // Keeping the name the server gave them is always allowed.
      if (holder) return holder === id;
      if (SYSTEM_USERNAMES.has(username) || username.startsWith('user_')) return false;
      return !(await isReserved(username));
    },
    async backfillUsernames() {
      const missing = (await store.list()).filter((user) => !user.username);
      if (missing.length === 0) return;
      const { internalAdapter } = await context();
      for (const user of missing)
        await internalAdapter.updateUser(user.id, { username: await freeUsername(user.email) });
    },
    async setRole(id, role) {
      if (!(await store.setRole(id, role))) return;
      // The sessions Better Auth keeps beside the database carry the person: refresh them.
      const { internalAdapter } = await context();
      const user = await internalAdapter.findUserById(id);
      if (user) await internalAdapter.refreshUserSessions(user);
    },
    async turnOffTwoStep(id) {
      const account = await store.find(id);
      if (!account?.twoStep) return false;
      const { internalAdapter, adapter } = await context();
      await adapter.deleteMany({ model: 'twoFactor', where: [{ field: 'userId', value: id }] });
      await internalAdapter.updateUser(id, { twoFactorEnabled: false });
      await internalAdapter.deleteUserSessions(id);
      return true;
    },
    countAdmins: () => store.countAdmins(),
    async delete(id) {
      const { internalAdapter } = await context();
      // Its sessions first, from the database and any cache beside it.
      await internalAdapter.deleteUserSessions(id);
      // Its Sign in with Apple is revoked at Apple, as Apple asks of an app
      // that deletes accounts (D250), as the client that was given the token.
      if (apple)
        for (const account of await internalAdapter.findAccounts(id)) {
          const token = account.refreshToken ?? account.accessToken;
          if (account.providerId !== 'apple' || !token) continue;
          const clientId = account.idToken ? appleClaims(account.idToken)?.aud : undefined;
          // Apple's answer does not hold the deletion up: the person can
          // still remove the app at Apple themselves.
          if (clientId)
            await apple
              .revoke(token, account.refreshToken ? 'refresh_token' : 'access_token', clientId)
              .catch(() => false);
        }
      await store.delete(id);
    },
    async standIn(address, name) {
      const shown = `${name.trim().slice(0, 80) || address.split('@')[0]} · ${address.split('@')[1]}`;
      const { internalAdapter } = await context();
      let user = await store.byUsername(address);
      if (!user) {
        try {
          const made = await internalAdapter.createUser(
            {
              email: `${crypto.randomUUID()}@${STAND_IN_DOMAIN}`,
              name: shown,
              emailVerified: true,
              role: 'member',
              username: address,
              usernameConfirmed: true,
            },
            { method: 'admin' },
          );
          user = await reread(made.id);
        } catch (failure) {
          // Made at the same moment by another call: use that one.
          user = await store.byUsername(address);
          if (!user) throw failure;
        }
      } else if (user.name !== shown) {
        await internalAdapter.updateUser(user.id, { name: shown });
        user = await reread(user.id);
      }
      if (!isStandIn(user)) throw new Error(`${address} is not a stand-in`);
      return user;
    },
    async passwordResetLink(id, expiresInSeconds = RESET_LINK_SECONDS) {
      const { internalAdapter, baseURL } = await context();
      const bytes = crypto.getRandomValues(new Uint8Array(24));
      const token = btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
      await internalAdapter.createVerificationValue({
        identifier: `reset-password:${token}`,
        value: id,
        expiresAt,
      });
      const url = `${baseURL}/reset-password/${token}?callbackURL=${encodeURIComponent(resetPasswordPage(auth))}`;
      return { url, expiresAt };
    },
    async consents(userId) {
      return (await store.consents(userId)).map(({ id, clientId, createdAt }) => ({
        id,
        clientId,
        createdAt,
      }));
    },
    clientName: (clientId) => store.clientName(clientId),
    clientRedirects: (clientId) => store.clientRedirects(clientId),
    clients: (clientIds) => store.clients(clientIds),
    async rememberAssistant(userId, clientId, allowedAt) {
      if (!(await store.find(userId)))
        throw new AccountError('not_found', 'There is no such account.');
      const ctx = await context();
      const provider = ctx.getPlugin('oauth-provider') as {
        options: OAuthOptions<Scope[]>;
      } | null;
      if (!provider) return 'not_found';
      // The provider's own lookup, which fetches and stores a metadata document.
      const api = getOAuthProviderApi({ context: ctx } as never, provider.options);
      const client = await Promise.resolve()
        .then(() => api.getClient(clientId))
        .catch(() => null);
      if (!client || client.disabled) return 'not_found';
      if (await store.consent(userId, client.clientId)) return 'already';
      // No scopes, so the consent page asks again before any token is issued.
      await store.addConsent(userId, client.clientId, allowedAt);
      return 'remembered';
    },
    async hasOidcSignIn(userId) {
      const signIns = await (await context()).internalAdapter.findAccounts(userId);
      return signIns.some((row) => row.providerId === OIDC_PROVIDER_ID);
    },
    async oidcSignInTokens(userId) {
      const signIns = await (await context()).internalAdapter.findAccounts(userId);
      const row = signIns.find((one) => one.providerId === OIDC_PROVIDER_ID);
      return row ? { idToken: row.idToken ?? null, accessToken: row.accessToken ?? null } : null;
    },
    async providerSignIns(userId, providers) {
      const signIns = await (await context()).internalAdapter.findAccounts(userId);
      return providers.filter((id) => signIns.some((row) => row.providerId === id));
    },
    linkOidcSignIn: (userId, subject) => accounts.linkSignIn(userId, OIDC_PROVIDER_ID, subject),
    async linkSignIn(userId, providerId, subject) {
      if (!subject.trim())
        throw new AccountError('not_found', 'A subject is needed to link a sign-in.');
      if (!(await store.find(userId)))
        throw new AccountError('not_found', 'There is no such account.');
      const taken = await store.signedInBy(providerId, subject);
      if (taken && taken !== userId)
        throw new AccountError('signed_in_elsewhere', 'Another account signs in as this subject.');
      if (taken) return 'already';
      const { internalAdapter } = await context();
      const own = await internalAdapter.findAccounts(userId);
      if (own.some((row) => row.providerId === providerId))
        throw new AccountError('signed_in_elsewhere', 'This account signs in as another subject.');
      await internalAdapter.createAccount({
        userId,
        providerId,
        accountId: subject,
      });
      return 'linked';
    },
    async forgetOidcSignIns() {
      await store.forgetSignIns(OIDC_PROVIDER_ID);
    },
    async forgetSignIns(providerId) {
      await store.forgetSignIns(providerId);
    },
  };
  return accounts;
}

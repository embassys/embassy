/** What every part of the storage contract shares: the backend under test, its clock and its fixtures. */
import { afterAll, beforeAll, beforeEach, describe } from 'vite-plus/test';
import { idOf, type Id, type IdKind, type SaveConnection, type Storage } from '../src/index.ts';

export interface StorageHarness {
  storage: Storage;
  /** Creates an owner the way Better Auth would, with these of its fields. */
  addUser(
    id: string,
    email: string,
    fields?: {
      username?: string;
      role?: string;
      guest?: boolean;
      /** Whether their own agents waited for them (D150), as a server before D263 kept it. */
      requireOwnAgentApproval?: boolean;
      emailVerified?: boolean;
      createdAt?: Date;
    },
  ): Promise<void>;
  /** Registers an OAuth client the way Better Auth's OAuth server would, at `createdAt` when given. */
  addClient(
    clientId: string,
    name: string | null,
    createdAt?: Date,
    redirectUris?: string[],
    softwareId?: string | null,
  ): Promise<void>;
  /** Records that an account signs in with a provider as a subject, the way Better Auth would. */
  addSignIn(userId: string, providerId: string, accountId: string): Promise<void>;
  /** Adds a passkey for an account, the way Better Auth's passkey plugin would; answers its credential ID. */
  addPasskey(userId: string): Promise<string>;
  /** Removes a passkey by its credential ID, the way Better Auth would. */
  removePasskey(credentialId: string): Promise<void>;
  /** Deletes an owner the way Better Auth would. */
  deleteUser(id: string): Promise<void>;
  /** Sets the clock the backend uses for the times it writes and compares on its own. */
  setNow(now: Date): void;
  /** Empties every table. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export const NOW = new Date('2026-10-17T12:00:00Z');

/** The two people every test starts with, and a third some add. */
export const OWNER = idOf('user', 'owner');
export const OTHER = idOf('user', 'other');
export const THIRD = idOf('user', 'third');

/** A well-formed ID of this kind that names no row. */
export function nothing<K extends IdKind>(kind: K): Id<K> {
  return idOf(kind, '00000000-0000-4000-8000-000000000000');
}

export function account(overrides: Partial<SaveConnection> = {}): SaveConnection {
  return {
    ownerId: OWNER,
    connector: 'google',
    subject: 'g-1',
    label: 'owner@example.com',
    scopes: ['openid', 'calendar'],
    accessToken: 'sealed-access',
    refreshToken: 'sealed-refresh',
    expiresAt: new Date('2026-10-17T13:00:00Z'),
    ...overrides,
  };
}

/** The backend under test, once the suite opened it. */
export interface Suite {
  readonly harness: StorageHarness;
  readonly storage: Storage;
}

/** Runs `areas` against a backend opened once, each test on emptied tables with two people. */
export function suite(
  name: string,
  open: () => Promise<StorageHarness>,
  areas: ((suite: Suite) => void)[],
): void {
  describe(`${name} storage`, () => {
    let harness: StorageHarness;
    const opened: Suite = {
      get harness() {
        return harness;
      },
      get storage() {
        return harness.storage;
      },
    };

    beforeAll(async () => {
      harness = await open();
    });
    afterAll(() => harness.close());
    beforeEach(async () => {
      harness.setNow(new Date());
      await harness.reset();
      await harness.addUser('owner', 'owner@example.com');
      await harness.addUser('other', 'other@example.com');
    });

    for (const area of areas) area(opened);
  });
}

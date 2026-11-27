/**
 * Migration 0030 (D187): per-permission exceptions are kept as they were,
 * waiting to be carried over to `own_access` and `shared_access` by the
 * server, which knows each capability's kind of data. Each backend migrates
 * a database to 0029, adds them, applies 0030 and checks here.
 */
import { expect } from 'vite-plus/test';
import type { Id, Storage } from '../src/index.ts';
import { account, NOW, OTHER, OWNER } from './harness.ts';

/**
 * A row of `permission_assistants` as a release before 0030 wrote it, which
 * the backend's test inserts in its own SQL (the store now writes 0030's
 * columns).
 */
export type OldLimit = (
  permissionId: Id<'permission'>,
  clientId: string,
  state: 'allowed' | 'ask' | 'blocked',
  connectionIds: Id<'connection'>[] | null,
) => Promise<void>;

/**
 * Before 0030: an own permission with Claude blocked on it and ChatGPT
 * allowed on one account, and one shared with someone else, whose Claude asks
 * first on it. Answers both permissions' IDs.
 */
export async function ownLimitsBefore(
  storage: Storage,
  addLimit: OldLimit,
): Promise<{ own: Id<'permission'>; shared: Id<'permission'> }> {
  const work = await storage.system.connections.save(account());
  const home = await storage.system.connections.save(account({ subject: 'g-2' }));
  const { permission } = await storage.system.permissions.request(
    {
      ownerId: OWNER,
      holderId: OWNER,
      capability: 'mail.read',
      terms: {},
      termsKey: 'own',
      purpose: 'Read email',
      requestedBy: 'claude',
      requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
      askedUntil: null,
    },
    NOW,
  );
  await storage.system.permissions.approve(
    permission.id,
    OWNER,
    { once: false, validUntil: null, connectionIds: [work.id, home.id] },
    NOW,
  );
  await addLimit(permission.id, 'claude', 'blocked', null);
  await addLimit(permission.id, 'chatgpt', 'allowed', [work.id]);
  const asked = await storage.system.permissions.request(
    {
      ownerId: OWNER,
      holderId: OTHER,
      capability: 'mail.read',
      terms: {},
      termsKey: 'shared',
      purpose: 'Read email',
      requestedBy: 'claude',
      requestExpiresAt: new Date(NOW.getTime() + 86_400_000),
      askedUntil: null,
    },
    NOW,
  );
  await storage.system.permissions.approve(
    asked.permission.id,
    OWNER,
    { once: false, validUntil: null, connectionIds: [work.id] },
    NOW,
  );
  await addLimit(asked.permission.id, 'claude', 'ask', null);
  return { own: permission.id, shared: asked.permission.id };
}

/** After 0030: every exception waits to be carried, and the new settings work. */
export async function expectOwnLimitsAfter(
  storage: Storage,
  ids: { own: Id<'permission'>; shared: Id<'permission'> },
): Promise<void> {
  const waiting = await storage.system.permissions.limitsToCarry();
  expect(
    waiting
      .map((w) => [w.permission.id, w.limit.clientId, w.limit.state].join(' '))
      .sort((a, b) => a.localeCompare(b)),
  ).toEqual(
    [`${ids.own} chatgpt allowed`, `${ids.own} claude blocked`, `${ids.shared} claude ask`].sort(
      (a, b) => a.localeCompare(b),
    ),
  );
  expect(waiting.find((w) => w.limit.clientId === 'chatgpt')!.limit.connectionIds).toHaveLength(1);
  expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([]);
  expect(await storage.system.permissions.sharedAccess(OTHER)).toEqual([]);
  const [connection] = await storage.system.connections.list(OWNER);
  const key = { userId: OWNER, clientId: 'claude', connectionId: connection!.id, kind: 'email' };
  const pair = { userId: OTHER, clientId: 'claude', ownerId: OWNER, kind: 'email' };
  await storage.system.permissions.carryLimits(
    { own: [{ ...key, state: 'blocked' }], shared: [{ ...pair, state: 'ask' }] },
    waiting.map((w) => ({ permissionId: w.permission.id, clientId: w.limit.clientId })),
    NOW,
  );
  expect(await storage.system.permissions.ownAccess(OWNER)).toEqual([
    { ...key, state: 'blocked', updatedAt: NOW },
  ]);
  expect(await storage.system.permissions.sharedAccess(OTHER)).toEqual([
    { ...pair, state: 'ask', updatedAt: NOW },
  ]);
  expect(await storage.system.permissions.limitsToCarry()).toEqual([]);
}

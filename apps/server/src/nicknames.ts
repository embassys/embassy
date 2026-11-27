/**
 * Private nicknames: a person's own name for
 * someone they share with, shown on their access list and taken as a target
 * by their assistants. A nickname names only someone the two already dealt
 * with, so it cannot confirm a stranger's account.
 */
import type { Storage, Id } from '@embassys/storage';

/**
 * Whether these two dealt with each other, in either direction and in any
 * state: a request denied last month still makes them not strangers.
 */
export async function related(storage: Storage, a: Id<'user'>, b: Id<'user'>): Promise<boolean> {
  const [given, received] = await Promise.all([
    storage.system.permissions.list({ ownerId: a }),
    storage.system.permissions.list({ ownerId: b }),
  ]);
  return given.some((p) => p.holderId === b) || received.some((p) => p.holderId === a);
}

/**
 * The one person `askerId` calls `target`, among those they dealt with; null
 * when none or several are. An address or `@username` is never a nickname.
 */
export async function nicknamed(
  storage: Storage,
  askerId: Id<'user'>,
  target: string,
): Promise<Id<'user'> | null> {
  if (target.includes('@')) return null;
  const found: Id<'user'>[] = [];
  for (const id of await storage.system.nicknames.find(askerId, target.trim()))
    if (await related(storage, askerId, id)) found.push(id);
  return found.length === 1 ? found[0]! : null;
}

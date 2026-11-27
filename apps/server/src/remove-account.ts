/**
 * Removes one kind of data on an owner's account completely, as Remove does
 * (`POST /v1/connections/{id}/remove`): every permission and share link that
 * only it served ends, those it shared with other accounts lose it, and the
 * account's kind is deleted at the provider and here. Deleting a custom
 * connector (D236) removes each of its developer's accounts of it the same way.
 * Null when the account is already gone.
 */
import { permissionFacts } from '@embassys/core';
import type { Id } from '@embassys/storage';
import type { ProductView } from './connections-api.ts';
import type { Services } from './services.ts';

export async function removeAccount(s: Services, userId: Id<'user'>, view: ProductView) {
  const { storage, access, permissions, connections, registry } = s;
  /** The capabilities that read or write this kind of data on this connector. */
  const capabilitiesOf = (v: ProductView) =>
    registry
      .definitions()
      .find((d) => d.id === v.connection.connector)
      ?.capabilities.filter((c) => c.kind === v.product.kind) ?? [];
  const now = new Date();
  const mine = storage.as(userId);
  const { narrowed, revoked } = await mine.permissions.dropConnection(
    view.connection.id,
    capabilitiesOf(view).map((capability) => capability.id),
    now,
  );
  for (const id of revoked) {
    await storage.system.actions.settle(id, 'expired', now);
    // The server ended it (a `system` revocation), for the audit trail.
    const ended = await mine.permissions.get(id);
    if (ended)
      await access.events.emit({
        type: 'permission.revoked',
        permission: permissionFacts(ended),
        actor: null,
        reason: 'account_removed',
      });
  }
  // A share link reads that one account, so it ends with it.
  await mine.shareLinks.dropConnection(
    view.connection.id,
    capabilitiesOf(view).map((capability) => capability.id),
    now,
  );
  for (const id of narrowed) {
    const after = await mine.permissions.get(id);
    // What waits for a check on the account it no longer covers expires.
    if (after)
      await permissions.dropped(
        { ...after, connectionIds: [...after.connectionIds, view.connection.id] },
        [view.connection.id],
      );
  }
  const done = await connections.removeKind(userId, view.connection.id, view.product.kind);
  if (!done) return null;
  return { revoked, narrowed, done };
}

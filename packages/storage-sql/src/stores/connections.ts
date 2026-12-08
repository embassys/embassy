import { productWindow, type ConnectionStore, type ProductKey } from '@embassys/storage';
import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { productOf, type StoreContext } from './context.ts';

export function createConnectionStore({ db, schema, now }: StoreContext): ConnectionStore {
  const { connections: table, connectionAttempts: attempts } = schema;
  /** A connection's columns but its tokens, which only `secrets` reads (D117). */
  const connectionColumns = {
    id: table.id,
    ownerId: table.ownerId,
    connector: table.connector,
    subject: table.subject,
    label: table.label,
    scopes: table.scopes,
    expiresAt: table.expiresAt,
    status: table.status,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };

  const { connectionProducts: products } = schema;
  /** One kind on a connection, only when the connection is the owner's. */
  const ownedProduct = (key: ProductKey) =>
    and(
      eq(products.kind, key.kind),
      eq(products.connectionId, key.connectionId),
      inArray(
        products.connectionId,
        db
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.id, key.connectionId), eq(table.ownerId, key.ownerId))),
      ),
    );
  const connections: ConnectionStore = {
    async addAttempt(attempt, at) {
      await db.delete(attempts).where(lt(attempts.expiresAt, at));
      await db.insert(attempts).values(attempt);
    },

    async takeAttempt({ state, ownerId, connector }) {
      const [row] = await db
        .delete(attempts)
        .where(
          and(
            eq(attempts.state, state),
            eq(attempts.ownerId, ownerId),
            eq(attempts.connector, connector),
          ),
        )
        .returning();
      return row ?? null;
    },

    async save(input) {
      const at = now();
      const [row] = await db
        .insert(table)
        .values({ ...input, status: 'active', createdAt: at, updatedAt: at })
        .onConflictDoUpdate({
          target: [table.ownerId, table.connector, table.subject],
          set: {
            label: input.label,
            scopes: input.scopes,
            accessToken: input.accessToken,
            expiresAt: input.expiresAt,
            status: 'active',
            updatedAt: at,
            ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
          },
        })
        .returning(connectionColumns);
      return row!;
    },

    async get(id, ownerId) {
      const [row] = await db
        .select(connectionColumns)
        .from(table)
        .where(and(eq(table.id, id), ownerId ? eq(table.ownerId, ownerId) : undefined));
      return row ?? null;
    },

    async secrets(id) {
      const [row] = await db
        .select({ accessToken: table.accessToken, refreshToken: table.refreshToken })
        .from(table)
        .where(eq(table.id, id));
      return row ?? null;
    },

    async list(ownerId, filter = {}) {
      const rows = await db
        .select(connectionColumns)
        .from(table)
        .where(
          and(
            eq(table.ownerId, ownerId),
            filter.status ? eq(table.status, filter.status) : undefined,
          ),
        )
        .orderBy(table.createdAt, table.id);
      return rows;
    },

    async remove(ownerId, id) {
      const [row] = await db
        .delete(table)
        .where(and(eq(table.id, id), eq(table.ownerId, ownerId)))
        .returning(connectionColumns);
      return row ?? null;
    },

    async updateTokens(id, update, expect) {
      const written = await db
        .update(table)
        .set({
          accessToken: update.accessToken,
          expiresAt: update.expiresAt,
          ...(update.refreshToken ? { refreshToken: update.refreshToken } : {}),
          ...(update.scopes?.length ? { scopes: update.scopes } : {}),
          updatedAt: now(),
        })
        .where(
          expect
            ? and(eq(table.id, id), eq(table.accessToken, expect.accessToken))
            : eq(table.id, id),
        )
        .returning({ id: table.id });
      return written.length > 0;
    },

    async leaseRefresh(id, holder, until, at) {
      const taken = await db
        .update(table)
        .set({ refreshHolder: holder, refreshUntil: until })
        .where(
          and(
            eq(table.id, id),
            or(
              isNull(table.refreshUntil),
              lt(table.refreshUntil, at),
              eq(table.refreshHolder, holder),
            ),
          ),
        )
        .returning({ id: table.id });
      return taken.length > 0;
    },

    async releaseRefresh(id, holder) {
      await db
        .update(table)
        .set({ refreshHolder: null, refreshUntil: null })
        .where(and(eq(table.id, id), eq(table.refreshHolder, holder)));
    },

    async setStatus(id, status) {
      await db.update(table).set({ status, updatedAt: now() }).where(eq(table.id, id));
    },
    async products(ownerId) {
      const rows = await db
        .select({ product: products })
        .from(products)
        .innerJoin(table, eq(table.id, products.connectionId))
        .where(eq(table.ownerId, ownerId))
        .orderBy(products.createdAt, products.connectionId, products.kind);
      return rows.map((row) => productOf(row.product));
    },
    async addProducts(connectionId, kinds, at) {
      if (!kinds.length) return;
      await db
        .insert(products)
        .values(kinds.map((kind) => ({ connectionId, kind, createdAt: at })))
        .onConflictDoUpdate({
          target: [products.connectionId, products.kind],
          set: { status: 'connected', disconnectedAt: null },
        });
    },
    async updateProduct(key, change, at) {
      const set = {
        ...(change.status
          ? {
              status: change.status,
              disconnectedAt: change.status === 'disconnected' ? at : null,
            }
          : {}),
        ...(change.visibleOnProfile === undefined
          ? {}
          : { visibleOnProfile: change.visibleOnProfile }),
        ...(change.searchWindow === undefined
          ? {}
          : { searchWindow: productWindow(change.searchWindow) as Record<string, unknown> | null }),
      };
      if (!Object.keys(set).length) {
        const [row] = await db.select().from(products).where(ownedProduct(key));
        return row ? productOf(row) : null;
      }
      const [row] = await db.update(products).set(set).where(ownedProduct(key)).returning();
      return row ? productOf(row) : null;
    },
    async removeProduct(key) {
      const [row] = await db.delete(products).where(ownedProduct(key)).returning();
      return row ? productOf(row) : null;
    },
  };

  return connections;
}

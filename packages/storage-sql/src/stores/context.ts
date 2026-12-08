import {
  productWindow,
  parsePermissionTerms,
  type ConnectionProduct,
  type Id,
  type IdKind,
  type Permission,
  type RemoteAssistant,
} from '@embassys/storage';
import { and, eq, gt, isNull, or, sql, type Column, type SQL } from 'drizzle-orm';
import type { SqlDatabase, SqlSchema } from '../database.ts';
import type { SqlDialect } from '../dialect.ts';

export interface StoreContext {
  db: SqlDatabase;
  schema: SqlSchema;
  dialect: SqlDialect;
  now: () => Date;
}

/** Rate-limit counters older than this have ended; no window is longer. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** A row of `template_executions`, where reads and writes are kept. */
export type Run = SqlSchema['templateExecutions']['$inferSelect'];

/**
 * True when `column`, which holds IDs of one kind, holds `id`, which may be of
 * another (and then matches nothing): `eq` takes only the column's own kind.
 */
export const holds = (column: Column, id: Id<IdKind>): SQL => sql`${column} = ${id}`;

export type PermissionRow = SqlSchema['permissions']['$inferSelect'];

export const permission = (row: PermissionRow): Permission => ({
  ...row,
  terms: parsePermissionTerms(row.terms),
});

export type ProductRow = SqlSchema['connectionProducts']['$inferSelect'];

export const productOf = (row: ProductRow): ConnectionProduct => ({
  ...row,
  searchWindow: productWindow(row.searchWindow),
});

export function remoteAssistantOf(row: RemoteAssistant): RemoteAssistant {
  return {
    id: row.id,
    userId: row.userId,
    remoteId: row.remoteId,
    name: row.name,
    createdAt: row.createdAt,
  };
}

/** Whether a permission row is currently active and unexpired at `at`. */
export const livePermission = (grants: SqlSchema['permissions'], at: Date) =>
  and(eq(grants.status, 'approved'), or(isNull(grants.validUntil), gt(grants.validUntil, at)));

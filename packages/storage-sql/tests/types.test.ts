/**
 * Compile-time checks of the shared types (D128): a query naming a column
 * the shared tables lack, or giving one a value of the wrong type, does not
 * compile, and `sqlSchema` refuses a backend schema that differs from them.
 * `vp check` type-checks this file; the tests only run what it declares.
 */
import type { Id } from '@embassys/storage';
import { and, eq } from 'drizzle-orm';
import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { expectTypeOf, test } from 'vite-plus/test';
import type { SchemaMismatch, SqlDatabase, SqlSchema } from '../src/database.ts';
import type { LeaseTable } from '../src/lease-queue.ts';

/** Never run: only compiled. Each `@ts-expect-error` fails the check once its line compiles. */
function queries(db: SqlDatabase, schema: SqlSchema, owner: Id<'user'>, link: Id<'shareLink'>) {
  const { connections, permissions } = schema;
  return [
    db
      .select()
      .from(connections)
      // @ts-expect-error a column name with a typo
      .where(eq(connections.ownerID, owner)),
    db
      .update(connections)
      // @ts-expect-error a typo in what an update sets
      .set({ statuss: 'active' })
      .where(eq(connections.ownerId, owner)),
    // @ts-expect-error a status the column does not hold
    db.update(connections).set({ status: 'paused' }),
    db
      .insert(permissions)
      // @ts-expect-error an insert missing a required column (`terms_key` and the rest)
      .values({ ownerId: owner, holderId: owner, capability: 'calendar.read' }),
    db
      .select({ id: permissions.id })
      .from(permissions)
      // @ts-expect-error an ID of another kind
      .where(and(eq(permissions.ownerId, owner), eq(permissions.id, link))),
  ];
}

test('a query naming a column the shared tables lack does not compile', () => {
  expectTypeOf(queries).toBeFunction();
});

test('the shared tables match themselves', () => {
  expectTypeOf<SchemaMismatch<SqlSchema>>().toBeNever();
});

test('a backend schema that differs from the shared tables is refused, with each difference', () => {
  const time = <N extends string>(name: N) => timestamp(name, { withTimezone: true });
  const invites = pgTable('invites', {
    id: text('id').$type<Id<'invite'>>().primaryKey(),
    email: text('mail').notNull(),
    role: text('role').notNull(),
    tokenHash: text('token_hash'),
    invitedBy: integer('invited_by'),
    expiresAt: time('expires_at').notNull(),
    extra: text('extra'),
  });
  const settings = pgTable('setting', {
    key: text('key').primaryKey(),
    value: text('value').notNull(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  });
  type With<N extends keyof SqlSchema, T> = Omit<SqlSchema, N> & { [K in N]: T };
  expectTypeOf<SchemaMismatch<With<'invites', typeof invites>>>().toEqualTypeOf<
    | 'invites.id: required on insert there'
    | 'invites.email: name is mail'
    | 'invites.tokenHash: nullable there'
    | 'invites.invitedBy: type differs'
    | 'invites.createdAt: missing'
    | 'invites.extra: not in the shared tables'
  >();
  expectTypeOf<
    SchemaMismatch<With<'settings', typeof settings>>
  >().toEqualTypeOf<'settings: name is setting'>();
  expectTypeOf<SchemaMismatch<Omit<SqlSchema, 'settings'>>>().toEqualTypeOf<'settings: missing'>();
});

test('both lease queues have the same lease columns', () => {
  type Lease<T extends LeaseTable> = Pick<
    T['$inferSelect'],
    'attempts' | 'nextAttemptAt' | 'finishedAt' | 'createdAt'
  >;
  expectTypeOf<Lease<SqlSchema['mcpDeliveries']>>().toEqualTypeOf<
    Lease<SqlSchema['pushDeliveries']>
  >();
});
